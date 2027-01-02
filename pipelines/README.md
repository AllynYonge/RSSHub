# pipelines — 非破坏式 AI 中间处理（原生路由 + URL 参数模式）

本方案通过 RSSHub 内核里一个**极薄 unwind 中间件钩子**把 AI 处理挂到原生路由流水线上，外部挂载目录 `pipelines/` 承载全部业务逻辑、提示词与配置。

- **一次性极薄内核改动（3 处，需构建一次镜像）**：
  1. `lib/middleware/pipeline-hook.ts`：先 `await next()`，仅在 unwind 阶段、且 `?pipeline=` 非空并且 `ctx.get('data')` 存在时，用运行时变量 `pathToFileURL(PIPELINES_MIDDLEWARE_PATH).href` 动态 `import()` 外部模块（成功加载结果缓存；失败不缓存可重试）。模块不存在、加载失败或 `applyPipeline` 抛错只记 error 日志并 **fail-open 返回原 `data`**。
  2. `lib/app-bootstrap.tsx`：注册在 `antiHotlink` 之后、`parameter` 之前（+2 行）。
  3. `lib/utils/cache/route-key.ts`：`postProcessParams` 加入 `pipeline`、`pipeline_min_score`、`pipeline_badge`，使带/不带 `?pipeline=` 共享同一份上游抓包缓存，不重复抓 Twitter。
- **unwind 顺序**：`route → cache（原样缓存上游原始数据并释放 controlKey 锁）→ parameter（先完成 filterout/filter/limit/HTML 清洗）→ pipelineHook（只对 filterout 后剩下的条目做 AI）→ antiHotlink → header（按最终数据算 ETag）→ template（渲染 RSS/Atom/JSON）`。
- **以后日常扩展与调参永免 rebuild**：修改 `pipelines/` 下的 `.mjs` 后只需 `docker compose restart rsshub`（重载 ESM 模块）；修改 `rules.json` 连重启都不用。

## 目录结构

```
pipelines/
  middleware.mjs               # 外部入口，导出 applyPipeline(ctx, data)（另导出 createApplyPipeline 工厂供测试/DI）
  lib/
    config.mjs                 # defaults + presets 校验与 mtimeMs+size 热加载（错误保留上一份合法配置）
    llm.mjs                    # 直连 magpie 网关的 undici fetch 客户端（超时/重试/熔断/并发池）
    store.mjs                  # 独立 ioredis（aihub:v1:item:* 7 天 EX TTL，绝不碰 rsshub:*）+ 内存降级
    steps.mjs                  # 可插拔步骤：aiFilterScore（含 showScoreBadge）与 aiTranslate（去尾部时间戳+保留原文）
    runner.mjs                 # URL 参数解析、单条 LLM single-flight、同步预算 + 后台继续补齐 item 缓存
    utils.mjs                  # HTML/JSON 工具、时间戳剥离、mapLimit 等
  config/
    rules.example.json         # 脱敏示例（git 跟踪）
    rules.json                 # 本机生效配置（.git/info/exclude 排除，不入 git）
  test/*.test.mjs              # node:test + node:assert/strict 单元测试
```

`.dockerignore` 的 `# folders` 已排除 `pipelines`，镜像内部不会 bake 进任何 `pipelines/` 或 `rules.json`；容器运行时由 `docker-compose.yml` 把 `./pipelines` 挂载到 `/app/pipelines`（只读）。

## 订阅用法与 URL 参数

以 `poteto` 为例（`R` 为原生 RSSHub 路由地址，例如 `http://<host>:1200/twitter/user/poteto/...`）：

- **原生路由（不带 `pipeline`）**：保持 100% 原有行为与原文输出，钩子 0 开销直接跳过。
- **开启流水线预设**：在 `R` 末尾追加 `&pipeline=default`（若 `R` 还没有 `?`，用 `?pipeline=default`）。
  - 支持 RSSHub 原生参数：`?format=json`（JSON Feed）、`&format=rss`（默认 RSS）、`&limit=N`、`&filterout=...` 等；`filterout` 在 `parameter` unwind 阶段**先于** AI 执行，被过滤掉的条目不会送 AI。
- **参数语法**：
  - `?pipeline=<presetName>`：命中 `rules.json` 的 `presets.<name>` 步骤列表（如 `presets.default`）。
  - `?pipeline=score,translate` 或 `?pipeline=aiFilterScore,aiTranslate`：逗号分隔步骤别名/步骤名组合（`score`→`aiFilterScore`，`translate`→`aiTranslate`），也支持已注册的其他步骤类型名。同名 token 顺序执行。
  - 未知预设或未知步骤：打 warn 日志并忽略；若解析后没有任何有效步骤，打 warn 并原样返回 `data`。
  - `&pipeline_min_score=<1-10>`：覆盖结果中所有 `aiFilterScore.minScore`（非法值忽略并 warn）。因为分数 item 缓存 key 只含 `model+prompt+text` 不含 `minScore`，调阈值直接复用已缓存分数。
  - `&pipeline_badge=0|1|true|false`：覆盖 `aiFilterScore.showScoreBadge`。

## `rules.json` 结构（`defaults` + `presets`）

```json
{
    "defaults": {
        "model": "auto/kimi-k3.2-flash",
        "minScore": 5,
        "concurrency": 3,
        "requestTimeoutMs": 15000,
        "maxRetries": 1,
        "syncBudgetMs": 8000,
        "maxTokens": 2048,
        "reasoningEffort": "low"
    },
    "presets": {
        "default": [
            {
                "type": "aiFilterScore",
                "minScore": 5,
                "showScoreBadge": true,
                "prompt": "……评分提示词（输出 JSON {\"score\": ..., \"reason\": \"...\"}）……"
            },
            {
                "type": "aiTranslate",
                "keepOriginalTitle": false,
                "includeOriginalTitleInDescription": true
            }
        ]
    }
}
```

- 预设数组元素也可写简写字符串（如 `["score", "translate"]`）或 `{ "pipeline": [...] }` 形式。
- **热加载**：每次请求按 `fs.stat` 的 `mtimeMs` + `size` 检查，未变零读取开销；语法或校验错误打 error 日志并沿用上一份合法配置，绝不崩溃。preset 名仅允许字母/数字/`_`/`-`。
- **LLM 与输出约束**：
  - `llm.mjs` 使用 `createRequire('/app/package.json')('undici').fetch` 直连 `${MAGPIE_GATEWAY_URL}/chat/completions`（`Authorization: Bearer ${MAGPIE_GATEWAY_KEY}`），绕过 RSSHub 全局限速与 `ofetch` 重试；单次 15s `AbortSignal.timeout`，并发池 3；只对 429/5xx/超时/网络错误重试最多 1 次，400/401/403 绝不重试；连续服务失败 3 次熔断 60s。
  - `aiFilterScore`：低于 `minScore` 丢弃；AI 异常/解析失败/score 越界 fail-open 保留原文且不写脏缓存。`showScoreBadge: true` 时在最终 `description` 最顶部插入 HTML 转义后的 `<p class="ai-score-badge"><strong>AI 评分 X/10</strong>：理由</p>`（侧信道传递，不进 LLM、不进原文区、不加临时 item 字段）。
  - `aiTranslate`：先剥离输入副本末尾的 `<hr><small>...时间...</small>` 与尾部时间戳行再送 LLM（prompt 亦禁止重复输出时间戳，并对结果兜底清理）；译文输出为 `<div class="ai-zh-translation">…</div>`，随后 `<hr/>` + 可选原文标题行 + **逐字未改动的原始英文 HTML（含图片、视频、链接和 `<small>` 时间戳）**。中文为主条目默认跳过翻译。
  - 所有 `applyPipeline` 结果设置 `allowEmpty: true`，全被过滤也不会触发 `parameter.ts` 空内容 503；返回新 `Data` 对象，绝不原地修改传入的 `data`。

## 同步预算、后台补齐与缓存键

- 每个条目通过 `runPipelineSteps` 串行走完其步骤，多条目由外层并发池（默认 `concurrency: 3`）并发执行；进程内共享 `llmInFlight` Map 对相同 `(model, systemPrompt, userText)` 的进行中 LLM 请求做单飞（single-flight），并发阅读器请求不会重复调用 LLM。
- **单条 Redis 缓存**：`aihub:v1:item:<step>:<sha256(model\0prompt\0text)>`，`EX 604800`（7 天）。独立 `ioredis` 客户端直连 `REDIS_URL`，绝不读写 `rsshub:*` 键或锁。
- **防阅读器超时**：
  - 全部命中 item 缓存 → 毫秒级直接返回完整 AI 结果；
  - 有未命中条目 → 在 `defaults.syncBudgetMs`（默认 `8000`ms）内并发执行；
  - 超时未完成 → **立即返回已完成条目的 AI 结果 + 未完成条目的原文兜底**（`allowEmpty: true`），同时后台任务继续跑完剩余条目的 AI，并把成功结果写入 `aihub:v1:item:*`（后台硬上限约 55s 防失控）；下一次刷新直接命中缓存拿全量结果。

## 新增预设 / 新步骤

- **加预设**：在 `rules.json` 的 `presets` 下加一个键（如 `"translateOnly": [{ "type": "aiTranslate" }]`），保存即热生效，用 `?pipeline=translateOnly` 访问。想加新默认模型之外的模型可在 `defaults.model` 或步骤内覆盖。
- **加新步骤代码**：在 `pipelines/lib/steps.mjs` 编写 `async (item, stepConfig, context) => DataItem | null`，在 `createStepRegistry()` 中 `registry.set('myStep', handler)`，执行 `docker compose restart rsshub`（不重建镜像）。之后在 `presets` 或 `?pipeline=myStep` 中即可使用。

## 构建与运维命令

```bash
# 首次把极薄钩子编进本地镜像（只做这一次；日常改 pipelines/ 不需要再 build）
docker compose build rsshub && docker compose up -d rsshub

# 日常改 pipelines/*.mjs 后只重启
docker compose restart rsshub

# 单测与语法检查（宿主机 Node 24+）
node --check pipelines/middleware.mjs pipelines/lib/*.mjs
node --test pipelines/test/*.test.mjs
```
