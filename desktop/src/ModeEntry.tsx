import React, { useState } from "react";
import { Database, FlaskConical } from "lucide-react";
import { message } from "./ui";

const modes = [
  { id: "formal", title: "正式运行", description: "连接现有台账，管理员登录后管理团队账号与订阅。", icon: Database },
  { id: "demo", title: "模拟演示", description: "从员工登录开始，体验账号领用、订阅入账和待办处理。关闭后清除本轮数据。", icon: FlaskConical },
] as const;

export function ModeEntry() {
  const [active, setActive] = useState({ formal: false, demo: false });
  const [error, setError] = useState("");
  return (
    <main className="mode-entry">
      <div className="window-drag" aria-hidden="true" />
      <img src="./brand.png" alt="" />
      <h1>智订阅</h1>
      <div className="mode-choices">
        {modes.map(({ id, title, description, icon: Icon }) => (
          <section className="panel mode-choice" key={id}>
            <Icon size={22} aria-hidden="true" />
            <h2>{title}</h2>
            <p>{description}</p>
            <button className={id === "demo" ? "secondary" : ""} disabled={active[id]} onClick={async () => {
              setError("");
              setActive(previous => ({ ...previous, [id]: true }));
              try {
                await window.team.openMode(id);
              } catch (error) {
                setError(message(error));
              } finally {
                setActive(previous => ({ ...previous, [id]: false }));
              }
            }}>
              {active[id] ? "正在打开或已打开…" : "进入" + title}
            </button>
          </section>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
    </main>
  );
}
