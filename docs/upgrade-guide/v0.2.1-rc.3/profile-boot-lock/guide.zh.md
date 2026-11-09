---
kind: upgrade-guide
description: "profile 启动 API 使用异步持锁读取和应用持有的 profile 路径。"
---

# profile 启动 API 使用持锁读取

[English](guide.md) | 中文

## 变更

`prepareProfile` 现在返回 Promise。`runProfile` 的应用持有型 `resolvedProfile` 使用 `dir`，不再接收提前加载的 `profile`，以便恢复和加载共用 profile 锁。

## 迁移

1. 使用 `await` 等待 `prepareProfile`。
2. 使用应用持有的 profile 时，向 `runProfile` 传入 `resolvedProfile: { dir, installAnchor }`，然后检查应用是否按所选 bundle 启动。
