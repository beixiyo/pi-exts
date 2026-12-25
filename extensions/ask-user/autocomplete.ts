/** 为问卷编辑器解析当前会话的补全提供者与外部编辑器配置 */
import { type ExtensionContext, type ExtensionUIContext, getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent'
import type { AutocompleteProvider } from '@earendil-works/pi-tui'
import { isFn, isNum } from '../../lib/is'

/** 以 ui 实例为粒度缓存捕获到的最终补全链，随 session 重建/reload 自动释放 */
const captured = new WeakMap<object, { provider?: AutocompleteProvider }>()

/**
 * 懒注册一次透明观察者以获取当前会话完整的补全提供者（内置 @ / 以及所有已叠加扩展如 $、#）
 *
 * 首次调用发生在工具执行期间，晚于各扩展的 session_start，因此能拿到完整补全链末端与合并后的 triggerCharacters
 */
export function resolveAutocompleteProvider(ui: ExtensionUIContext | undefined): AutocompleteProvider | undefined {
  if (!ui || !isFn(ui.addAutocompleteProvider)) return undefined
  let slot = captured.get(ui)
  if (!slot) {
    slot = {}
    captured.set(ui, slot)
    ui.addAutocompleteProvider((current) => {
      slot!.provider = current
      return current
    })
  }
  return slot.provider
}

/** 从扩展上下文汇总问卷编辑器所需的补全与外部编辑器参数（复用 Pi 的 SettingsManager 与信任边界） */
export function resolveEditorSupport(
  ctx: Pick<ExtensionContext, 'ui'> & Partial<Pick<ExtensionContext, 'cwd' | 'isProjectTrusted'>>,
): QuestionnaireEditorSupport {
  const settings = SettingsManager.create(
    ctx.cwd ?? process.cwd(),
    getAgentDir(),
    { projectTrusted: ctx.isProjectTrusted?.() ?? false },
  )
  const rawMaxVisible = settings.getAutocompleteMaxVisible()
  const autocompleteMaxVisible = isNum(rawMaxVisible) && Number.isInteger(rawMaxVisible) && rawMaxVisible >= 3 && rawMaxVisible <= 20
    ? rawMaxVisible
    : undefined
  return {
    autocompleteProvider: resolveAutocompleteProvider(ctx.ui),
    autocompleteMaxVisible,
    externalEditorCommand: settings.getExternalEditorCommand(),
    cwd: ctx.cwd,
  }
}

/** 问卷内嵌编辑器共享的增强依赖 */
export interface QuestionnaireEditorSupport {
  autocompleteProvider?: AutocompleteProvider
  autocompleteMaxVisible?: number
  externalEditorCommand?: string
  cwd?: string
}
