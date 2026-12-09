# Repository Agent Guidelines

## 构建、清理与 GitHub CI/CD

- **减少本地构建与打包**：
  - 开发与修复阶段仅运行与改动直接相关的单元测试（例如 `node --test tests/<target>.test.js`），不默认跑全量构建和 `npm pack`。
  - 仅在测试显式依赖 `lib/` 或需要本地安装验证时执行 `npm run build`；完成后或提交前执行 `npm run clean` 清理本地 `lib/` 与 `*.tgz` 残留产物。
  - 正式发布由 GitHub Actions（`.github/workflows/ci-cd.yml`）在推送 `v*` 标签后统一完成可复现构建、全量测试、打包并直接上传到 GitHub Releases。
- **云端零 Actions 产物留存**：
  - 禁止在任何 GitHub Actions workflow 中使用 `actions/upload-artifact` 留存产物（失败信息直接看 Job 日志），仅在 GitHub Releases 保留正式 `.tgz` 安装包。

## CI 监控策略（节省 Token）

- **禁止持续轮询或流式监控**：推送分支或标签后，**不要**运行 `gh run watch` 或循环轮询构建状态，避免成功构建刷屏消耗大量 token。
- **按需介入、仅处理失败**：
  - 推送完成后直接返回 commit / tag 及 GitHub Actions 链接即可结束。
  - 仅在用户要求排查或已知构建失败时，执行单次查询定位失败项并只拉取失败日志：
    ```sh
    gh run list --limit 3 --json databaseId,headBranch,status,conclusion,url
    gh run view <run_id> --log-failed
    ```
