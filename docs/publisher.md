# InkOS → 拾页书城

当前仅对长篇小说启用。发布器只在显式运行命令或传入 `--publish` 时发送。既有工作区不会被批量迁移或默认上传。

## 准备

在 Agent 根目录运行 `pnpm install --frozen-lockfile`、`pnpm --filter @actalk/inkos-core build`；使用自动写作脚本前也要执行 `pnpm --filter @actalk/inkos build`。本地站点启动方式见 [网站说明](../../information-novle/README.md)。

只同步已有作品，最简单的方式是进入网站目录运行 `pnpm agent:sync --book <作品ID>`。若直接从此仓库使用发布器，请将站点 `.env` 的 **PUBLISHER_URL** 和 **PUBLISHER_TOKEN** 两项配置到运行环境，勿复制管理员密码和数据库连接。令牌须至少 32 字符，仅回环主机可以使用 HTTP。发布器不会自动读取另一个项目的密钥。

```sh
pnpm publish:sync --book example
pnpm publish:chapter --book example --chapter 3
pnpm publish:sync --all --dir /path/to/inkos-workspace
pnpm publish:sync --book example --retry
pnpm publish:book --book example
pnpm test:publisher
```

`publish:book` 将全部合格章节按原有版本重新推送，适合站点恢复后对账。`publish:sync` 仅发本地变更；`--retry` 只补发未确认且源文件没有变动的任务。`--all` 仅应对明确允许发布的工作区使用。**写作会调用配置的真实模型并可能计费**，如果确定要自动创作并同步，才运行 `pnpm shuangwen:auto --book example --count 10 --publish`。本地模拟验证不需要此命令。

## 输入及审核

默认工作区 `novels`，目录为 `works/<id>/source/`。读取 `book.json`、`chapters/index.json`、`chapters/0001_标题.md` 等标准文件。可在 `source/publisher.json` 增加仅用于发布的资料（不要修改严格校验的 `book.json`）：

```json
{
  "author": "示例笔名",
  "category": "历史",
  "summary": "作品简介",
  "cover": "cover.webp"
}
```

`cover` 可省略，只接受 `source` 同目录下的 PNG、JPEG、WebP 普通文件。审稿完成时在章节索引增加可选 `reviewedContentHash`，与 InkOS 正文剥离标题后的算法一致。审稿不可用、仍有问题、前文章节已修订、状态投影未完成、字数不符或正文改变时拦截。**旧作缺少审稿证据时，请在 Studio 重新审稿**；`inkos review` 仅显示审稿记录，不会重新生成。不要手工伪造指纹。

## 传输和恢复

- 授权为 `Authorization: Bearer <token>`。`PUT /api/v1/publisher/books/:id` 同步资料，`PUT .../:id/chapters/:n` 同步章节，`PUT .../:id/cover` 上传图片（`X-Revision`），`GET .../:id/manifest` 和 `GET .../:id/status` 返回最新版本、已发布版本、状态与排期。
- 本地 `.publisher/` 按站点和作品隔离，存放同步版本、摘要与待发送标记，不复制正文和凭证。每次运行先记录意图；连接失败、超时、429、5xx 最多尝试三次。收到成功响应后逐项落盘。运行期间同一本书互斥。进程崩溃后若有 `.lock` 残留，先确认其中的 PID 已不在运行，再移走**该本书**的锁文件。
- 退出码 0 表示同步完成（不代表公开），1 表示传输或配置失败，2 表示有章节被质量检查拦下。不要删除台账或让多份工作区同时写同一个来源 ID。409 表示旧版本或同版本冲突，需要核对站点清单和本地台账，不能强行覆盖。源文件被删除不会自动删除站点数据。
