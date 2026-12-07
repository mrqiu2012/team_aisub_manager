package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func signedDeviceID(r *http.Request) (string, bool) {
	id := r.Header.Get("X-Install")
	seconds, e := strconv.ParseInt(r.Header.Get("X-Time"), 10, 64)
	now := time.Now().Unix()
	return id, e == nil && uuid.MatchString(id) && seconds >= now-300 && seconds <= now+300
}

func validDeviceSignature(r *http.Request, body []byte, encodedKey string) bool {
	key, e := base64.StdEncoding.DecodeString(encodedKey)
	if e != nil || len(key) != ed25519.PublicKeySize {
		return false
	}
	sig, e := base64.StdEncoding.DecodeString(r.Header.Get("X-Signature"))
	if e != nil {
		return false
	}
	hash := sha256.Sum256(body)
	data := strings.Join([]string{r.Header.Get("X-Install"), r.Method, r.URL.Path, r.Header.Get("X-Time"), hex.EncodeToString(hash[:])}, "\n")
	return ed25519.Verify(key, []byte(data), sig)
}

type deviceRegistration struct {
	PublicKey, Host, OS, UserLabel, OSVersion, Version string
}

func (s service) registerDevice(r *http.Request) (any, error) {
	body, e := io.ReadAll(r.Body)
	if e != nil {
		return nil, bad("设备登记请求过大")
	}
	id, valid := signedDeviceID(r)
	if !valid {
		return nil, fault{401, "设备签名或时间无效"}
	}
	var v deviceRegistration
	if e = decode(body, &v); e != nil {
		return nil, e
	}
	if !short(v.Host, 200) || !short(v.UserLabel, 200) || (v.OS != "macos" && v.OS != "windows") || len(v.OSVersion) > 100 || len(v.Version) > 50 {
		return nil, bad("设备登记资料无效")
	}
	if !validDeviceSignature(r, body, v.PublicKey) {
		return nil, fault{401, "设备签名无效"}
	}
	ctx := r.Context()
	tx, e := s.db.Begin(ctx)
	if e != nil {
		return nil, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,62119))", id); e != nil {
		return nil, e
	}
	var stored string
	var device, profile int64
	var active bool
	e = tx.QueryRow(ctx, `SELECT coalesce(a.device_public_key,''),d.id,
 a.revoked_at IS NULL AND (d.retired_on IS NULL OR d.retired_on>`+teamTodaySQL+`)
FROM agent_install a JOIN device_profile dp ON dp.id=a.profile_id JOIN device d ON d.id=dp.device_id WHERE a.id=$1`, id).Scan(&stored, &device, &active)
	if e == nil {
		if stored != v.PublicKey || !active {
			return nil, fault{409, "设备登记冲突或设备已停用"}
		}
		operationFor(ctx).device = int(device)
		operationFor(ctx).target = "设备 #" + strconv.FormatInt(device, 10)
		return map[string]int64{"deviceId": device}, tx.Commit(ctx)
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return nil, e
	}
	e = tx.QueryRow(ctx, "INSERT INTO device(label,os_family) VALUES($1,$2) RETURNING id", v.Host, v.OS).Scan(&device)
	if e != nil {
		return nil, e
	}
	e = tx.QueryRow(ctx, "INSERT INTO device_profile(device_id,os_user_key,os_user_label) VALUES($1,$2,$3) RETURNING id", device, id, v.UserLabel).Scan(&profile)
	if e != nil {
		return nil, e
	}
	_, e = tx.Exec(ctx, `INSERT INTO agent_install(id,profile_id,host_name,os_family,os_version,agent_version,enrolled_at,device_public_key)
 VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$7)`, id, profile, v.Host, v.OS, v.OSVersion, v.Version, v.PublicKey)
	var conflict *pgconn.PgError
	if errors.As(e, &conflict) && conflict.Code == "23505" {
		return nil, fault{409, "安装标识或签名密钥已登记"}
	}
	if e != nil {
		return nil, e
	}
	_, e = tx.Exec(ctx, "INSERT INTO audit_event(actor_install_id,action,entity_name,entity_key) VALUES($1,'auto_register','device',$2)", id, strconv.FormatInt(device, 10))
	if e != nil {
		return nil, e
	}
	operationFor(ctx).device = int(device)
	operationFor(ctx).target = "设备 #" + strconv.FormatInt(device, 10)
	return map[string]int64{"deviceId": device}, tx.Commit(ctx)
}
