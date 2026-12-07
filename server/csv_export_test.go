package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/csv"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestCSVExport(t *testing.T) {
	url := os.Getenv("TEAM_SQL_TEST_URL")
	if url == "" {
		t.Skip("TEAM_SQL_TEST_URL is unset")
	}
	ctx := context.Background()
	db, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	svc := service{db: db}
	req := httptest.NewRequest("GET", "/v1/admin/export-csv", nil).WithContext(context.WithValue(ctx, operationContextKey{}, &operation{}))
	data, err := svc.exportCSV(req)
	if err != nil {
		t.Fatal(err)
	}
	archive := data.(csvArchive)
	reader, err := zip.NewReader(bytes.NewReader(archive), int64(len(archive)))
	if err != nil {
		t.Fatal(err)
	}
	if len(reader.File) != len(csvReports) {
		t.Fatalf("missing CSV: %d", len(reader.File))
	}
	for _, file := range reader.File {
		rc, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		text, err := io.ReadAll(rc)
		rc.Close()
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.HasPrefix(text, []byte("\uFEFF")) {
			t.Fatal(file.Name, " missing BOM")
		}
		rows, err := csv.NewReader(bytes.NewReader(text[3:])).ReadAll()
		if err != nil || len(rows) == 0 || len(rows[0]) < 2 {
			t.Fatalf("%s invalid header or records: %v", file.Name, err)
		}
	}
	tx, err := db.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	const note = "含逗号,双引号\"\n第二行"
	var out bytes.Buffer
	if err = writeReport(ctx, tx, &out, `SELECT $1::text AS "备注",'  =1+2'::text AS "文本",-12.30::numeric AS "金额",NULL::text AS "空值"`, pgx.QueryResultFormats{pgx.TextFormatCode}, note); err != nil {
		t.Fatal(err)
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(out.String(), "\uFEFF"))).ReadAll()
	if err != nil || len(rows) != 2 || rows[1][0] != note || rows[1][1] != "'  =1+2" || rows[1][2] != "-12.30" || rows[1][3] != "" {
		t.Fatalf("unexpected CSV fields: %v %v", rows, err)
	}
}
