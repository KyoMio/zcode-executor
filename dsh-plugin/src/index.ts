/**
 * dsh-zcode-executor，host 半场（Node）。
 *
 * 按 watchMode 起 `zcode-executor watch --json` 子进程（src/watch-process.ts，
 * always 常驻到 fiber dispose；on-demand 由 stream 路由的活跃连接数起停），并把三个路由挂进
 * 宿主 webServer（src/routes.ts，全部先过 connection.admit）。webServer / connection 用
 * ctx.inject 惰性注入（照 dsh-zen-remote 的 absent-half 模式）：composition 里没有这两个
 * 服务时回调根本不执行——插件行照常加载，只是不挂路由、不起 watch。
 *
 * 派单教学：ensureSkillLink 幂等软链 ~/.dsh/skills/zcode-executor → 包内 skill 目录
 * （src/skill-link.ts），systemPrompt 公告把派单通道与「挂起按授权分流」写进智能体的系统提示。
 * 浏览器半边经 package.json 的 dsh.client 声明走 exports["./client"]。
 *
 * 插件桥：另起 ctx.inject(['zenRemote'], …) 向 dsh-zen-remote 2.1 登记桥声明
 * （src/bridge.ts），远程会话里 zen-remote 的子客户端把三条路由改道到主服务端执行；
 * 没装 zen-remote 时该 inject 永不触发，插件照常。
 */

import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
// Type-only：这两个包把 webServer / connection 服务声明挂到 cordis Context 上（zen-remote 同款）
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'

import { registerBridgeDeclaration } from './bridge.ts'
import { resolveWatchSettings } from './config.ts'
import type { RowConfig } from './config.ts'
import { installReloadWatcher } from './reload.ts'
import { registerRoutes } from './routes.ts'
import { defaultDshHome, ensureSkillLink } from './skill-link.ts'
import { WatchProcess } from './watch-process.ts'

/** 插件名：cordis 对象插件的标识（同 dsh-auto-approve 等自研插件的惯例，用包名）。 */
export const name = 'dsh-zcode-executor'

/**
 * 依赖的服务：这里故意留空。路由要的 webServer / connection 走 apply 里的 ctx.inject
 * 惰性注入——声明在这里的话，没有这些服务的 composition（如 Electron）会让整行加载失败。
 */
export const inject: string[] = []

export { Config, resolveWatchSettings } from './config.ts'
export type { RowConfig } from './config.ts'

/**
 * systemPrompt 服务的最小结构面。宿主包 @deepseek-ai/dsh-system-prompt 不在 devDeps
 * （不为此多拉一个类型依赖），照 dsh-zen-remote dsh-push.mjs:312-320 的用法声明结构即可：
 * section 挂进调用行的 scope（返回 cordis effect disposer，行卸载自动撤销），order 150
 * 是官方约定的 tool-guidance 带（PromptSection.order 注释：工具指引用 100–199）。
 */
interface SystemPromptSlice {
  systemPrompt?: { section(section: { name: string, order: number, text: string }): unknown }
}

/**
 * 智能体系统提示里的派单公告。两三句说清通道是什么、细节去哪查、
 * 工作模式与授权边界；具体分流和应答安全条件以 skill 为准。
 */
const ANNOUNCE_TO_AGENT = [
  '本机有 zcode-executor 派单通道：把一件想清楚的开发任务写成任务单，派给本机 ZCode（GLM）'
  + '在隔离的执行副本（git worktree）里执行，用 git diff 和测试客观验收。',
  '派单前读取 skill「zcode-executor」：主 agent 编排，返工投原执行会话、复审交原 review 会话；投递后先推进独立工作，无事可做再等待。',
  '挂起先按任务授权判断，遵守 skill 的应答安全条件及上层审批限制；越界、无法确认或规则要求人工决定的才转用户。',
].join('')

/**
 * @param ctx - 插件行上下文。
 * @param config - 插件行配置（volatile 引用）。
 */
export function apply(ctx: Context, config: RowConfig = {}): void {
  // apply 时读一次；三个 volatile 字段的变更走下面的热重载守卫（指纹变了 → fiber.restart
  // 重载插件行，apply 重跑、这里读到新值）。
  const settings = resolveWatchSettings(config)

  // 配置热重载：设置页保存只动 volatile 字段时宿主不重启
  // 插件行、只广播 loader/volatile-update——监听它并对解析值做指纹比对，变了就重载行，
  // watch 进程与路由随之用新 execPath/watchMode 重建；announceToAgent 同样走行重载
  // （公告的 section 生命周期挂在行上），不精细到只撤销公告。
  installReloadWatcher(ctx, config)

  // 教学件一：skill 软链。幂等，占名者不指向本包只 warn；dispose 由 ensureSkillLink
  // 内部挂在行 effect 上（只清自己的链接）。失败非致命，不阻断插件加载。
  // 软链没就绪（foreign/error）时公告仍会引用 skill「zcode-executor」，补一行 warn 把两者连起来。
  void ensureSkillLink(ctx, defaultDshHome()).then((handle) => {
    if (handle.outcome !== 'foreign' && handle.outcome !== 'error') return
    ctx.logger.warn(
      'skill 软链未就绪（%s：%s），公告仍会引用 skill「zcode-executor」，智能体可能查不到教学',
      handle.outcome,
      handle.linkPath,
    )
  })

  // 教学件二：systemPrompt 公告。section 自带 cordis effect 生命周期（注册进本行 scope，
  // 行卸载自动撤销并广播 system-prompt/change）；inject 惰性注入——没有 systemPrompt
  // 服务的宿主组合里回调根本不执行，插件照常加载。
  ctx.inject(['systemPrompt'], (promptCtx) => {
    const host = promptCtx as Context & SystemPromptSlice
    if (!settings.announceToAgent || !host.systemPrompt) return
    try {
      host.systemPrompt.section({ name: 'zcode-executor', order: 150, text: ANNOUNCE_TO_AGENT })
      ctx.logger.info('派单公告已挂进 system prompt（announceToAgent）')
    } catch (e) {
      console.warn(`[dsh-zcode-executor] 无法注册 system prompt 公告: ${e instanceof Error ? e.message : String(e)}`)
    }
  })

  // 插件桥：向 dsh-zen-remote 2.1 登记桥声明（三条路由的转发许可）。放在
  // webServer 注入之外单独一支：装没装 zen-remote、装的是哪种角色，都与本插件的路由
  // 半场无关。dispose 由 registerBridgeDeclaration 内部挂 inject 子 fiber 的 effect。
  registerBridgeDeclaration(ctx, ctx.logger)

  ctx.inject(['webServer', 'connection'], (webCtx) => {
    webCtx.effect(() => {
      const watch = new WatchProcess({
        execPath: settings.execPath,
        cwd: homedir(), // hello.repo 为 null → 流里是全量会话，按仓库过滤归客户端
        mode: settings.watchMode,
        logger: ctx.logger,
      })
      if (settings.watchMode === 'always') watch.start()
      // cordis 4.2 起嵌套服务读取走 inject 纪律：connection.admit 内部会读
      // connection.authentication，直接在本 fiber 调它在 0.2.3-alpha.4 宿主上抛
      // 「cannot get property ... without inject」（webserver 层的统一 400，ZR-ADAPT-023A4
      // 实测实证）。照 dsh-zen-remote src/index.ts createAdmitFn 的解法：在
      // connection.authentication 子 fiber 里调用 admit；老宿主没有该服务时 inject
      // 回调不执行，退回原路径直调，两条路共用同一个 registerRoutes。
      let subFiberAdmit: ((req: Parameters<typeof webCtx.connection.admit>[0]) => ReturnType<typeof webCtx.connection.admit>) | undefined
      webCtx.inject(['connection.authentication'], (authCtx) => {
        subFiberAdmit = (req) => authCtx.connection.admit(req)
        authCtx.effect(() => () => { subFiberAdmit = undefined })
      })
      const unregister = registerRoutes({
        register: (route) => webCtx.webServer.register(route),
        admit: (req) => (subFiberAdmit ? subFiberAdmit(req) : webCtx.connection.admit(req)) as never,
        watch,
        // repo 路由的 sessionId 分支：每请求现查宿主 sessions 服务（它可能晚于
        // 本注入就绪；缺席回 null → 路由回 {repo:null}，不影响 cwd 分支）。get(id) 的
        // header.cwd 是会话当前工作目录。
        resolveSessionCwd: (sessionId) => {
          const sessions = webCtx.get('sessions') as
            | { get?(id: string): { header?: { cwd?: unknown } } | undefined }
            | undefined
          const session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
          const cwd = session?.header?.cwd
          return typeof cwd === 'string' && cwd !== '' ? cwd : null
        },
      })
      return () => {
        // 顺序：先摘路由（新连接进不来），再杀 watch 进程（存量订阅随 dispose 清空）
        unregister()
        watch.dispose()
      }
    }, 'zcode-executor: watch process and routes')
  })
}
