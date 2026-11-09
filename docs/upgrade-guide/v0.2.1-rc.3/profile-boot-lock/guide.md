---
kind: upgrade-guide
description: "Profile boot APIs use asynchronous locked reads and application-owned profile paths."
---

# Profile boot API uses locked reads

English | [中文](guide.zh.md)

## Change

`prepareProfile` now returns a promise. `runProfile` accepts an application-owned `resolvedProfile` with `dir` instead of an already loaded `profile`, so recovery and loading use the profile lock.

## Migration

1. Await calls to `prepareProfile`.
2. Pass `resolvedProfile: { dir, installAnchor }` to `runProfile` for an application-owned profile, then verify the application boots with its selected bundles.
