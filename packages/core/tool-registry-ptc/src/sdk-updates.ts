/** Append changed groups of PTC declarations over the Session's original SDK. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { PtcToolRegistry } from './index.ts'

const SDK = 'tools:sdk'
const GROUP = 'tools:sdk:inc:g'
const GROUP_NAME = /^tools:sdk:inc:g(?:[0-2]\d|3[01])$/u
const TOOL = '\n\nAvailable `run_code` tool '
const FENCE = '\n```'

interface Binding {
  name: string
  text: string
}

interface Section extends Binding {
  order: number
  interpolate?: boolean
  replacement?: string
  retire?: boolean
}

function groupIndex(name: string, count: number): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193)
  return (hash >>> 0) % count
}

// A committed SDK contains rendered text only. Accept a block only when its
// title and canonical property agree. Ambiguous names require a full update.
function bindings(text: string): Binding[] | undefined {
  if (!text) return []
  if (!text.startsWith(TOOL) || !text.endsWith(FENCE)) return
  const result: Binding[] = []
  for (const block of text.slice(TOOL.length, -FENCE.length).split(FENCE + TOOL)) {
    const name = /^`([\w.$:-]+)`:\n/u.exec(block)?.[1]
    if (!name || name <= (result.at(-1)?.name ?? '')) return
    const property = /^[a-zA-Z_$][\w$]*$/u.test(name) ? '.' + name : '[' + JSON.stringify(name) + ']'
    const signature = block.indexOf(FENCE)
    if (signature < 0 || !block.startsWith(FENCE + 'ts\ntools' + property + ': (args: ', signature)) return
    if (block.indexOf(FENCE, signature + FENCE.length) >= 0 || !block.includes(') => Promise<') || !block.endsWith('>')) return
    result.push({ name, text: TOOL + block + FENCE })
  }
  return result
}

function partition(text: string, count: number) {
  const end = text.indexOf(FENCE + TOOL)
  const offset = end < 0 ? text.length : end + FENCE.length
  const guide = text.slice(0, offset)
  if (!guide.endsWith(FENCE)) return
  const entries = bindings(text.slice(offset))
  if (!entries) return
  const groups = Array.from({ length: count }, (): Binding[] => [])
  for (const entry of entries) {
    const group = groups[groupIndex(entry.name, count)]
    if (!group) return
    group.push(entry)
  }
  return { guide, groups }
}

function withdrawal(before: readonly Binding[], after: readonly Binding[]): string {
  const live = new Set(after.map(entry => entry.name))
  const removed = before.filter(entry => !live.has(entry.name)).map(entry => entry.name)
  return removed.length ? ` Unavailable tools: ${JSON.stringify(removed)}.` : ''
}

function retirement(name: string): string {
  return `Disregard all updates to run_code group ${name.slice(GROUP.length)}. Follow the current SDK.`
}

// Admission compares each captured contribution with the committed one.
// Keep every outstanding override in the capture so a compaction between
// assembly and retry can rebuild from the baseline and the active groups.
function changes(original: Section, current: Section, old: ReadonlyMap<string, string>, count: number): Section[] | undefined {
  const base = partition(original.text, count)
  const next = partition(current.text, count)
  if (!base || !next || base.guide !== next.guide) return
  const updates: Section[] = []
  for (const [i, list] of next.groups.entries()) {
    const initial = base.groups[i] ?? []
    const id = String(i).padStart(2, '0')
    const name = GROUP + id
    const prior = old.get(name)
    const restore = initial.length === list.length && list.every((entry, j) => entry.text === initial[j]?.text)
    if (restore && !prior) continue
    const label = `[run_code group ${id}/${count}]`
    let removed = ''
    if (prior) {
      if (!prior.startsWith(label + ' ')) return
      const first = prior.indexOf(TOOL)
      const previous = bindings(first < 0 ? '' : prior.slice(first))
      if (!previous) return
      removed = withdrawal(previous, list)
    }
    const declarations = list.map(entry => entry.text).join('')
    const section = { name, order: current.order, interpolate: false }
    if (restore) {
      const status = list.length ? 'Restore its original tools below.' : 'This group is empty.'
      updates.push({ ...section, retire: true,
        text: `${label} Cancel every update to this group. ${status} Other groups stay unchanged.${removed}${declarations}` })
    } else {
      updates.push({ ...section, replacement: removed.trim(),
        text: `${label} This update replaces all earlier updates to this group. Use the following declarations over the original SDK. All other tools stay unchanged.${withdrawal(initial, list)}${declarations}` })
    }
  }
  return updates
}

/**
 * Track updates only for steps declaring the selected root's program entry.
 * @param ctx - Root registration scope.
 * @param registry - PTC root that owns the SDK.
 * @param count - Number of name groups, or zero for full SDK updates.
 * @returns Disposer for the listener and all group retirement notices.
 */
export function mountSdkUpdates(ctx: Context, registry: PtcToolRegistry, count: number): () => Promise<void> {
  const order = ctx.systemPrompt.getSectionOrder('TOOLS_SDK')
  const names = Array.from({ length: count }, (_, i) => GROUP + String(i).padStart(2, '0'))
  return ctx.effect(function* () {
    for (const name of names) {
      yield ctx.systemPrompt.section({ name, order, text: '', interpolate: false, retirement: retirement(name) })
    }
    yield ctx.on('system-prompt/assemble', async (input, context, next) => {
      // A separate contributor may already own the grouped SDK.
      if (input.sections.some(s => GROUP_NAME.test(s.name) && !s.retire && !names.includes(s.name))) return next()
      const source = input.sections.find(section => section.name === SDK)?.text
      const committed = context.session && ctx.systemPrompt.committedSections(context.session)
      const view = await next()
      if (view.sections.some(section => section.complete)) return view
      const sections = view.sections.filter(section => !names.includes(section.name) || section.text !== '')
      const sdk = sections.find(section => section.name === SDK)
      // An omitted contribution leaves its committed instructions alone.
      if (!sdk || !committed) return { ...view, sections }
      const old = new Map(committed
        .filter(s => GROUP_NAME.test(s.name) && s.text.startsWith(`[run_code group ${s.name.slice(-2)}/`))
        .map(s => [s.name, s.text]))
      const original = committed.find(s => s.name === SDK)
      if (!old.size && (!count || !original || original.text === sdk.text)) return { ...view, sections }
      if (count && registry.declaredBy(context.toolStep) && original && original.order === sdk.order && sdk.text === source &&
        sdk.interpolate === false && !sdk.retire && sdk.replacement === undefined &&
        !sections.some(s => names.includes(s.name)) && [...old.keys()].every(name => names.includes(name))) {
        const updates = changes(original, sdk, old, count)
        if (updates) {
          sections[sections.indexOf(sdk)] = { ...sdk, text: original.text }
          return { ...view, sections: [...sections, ...updates] }
        }
      }
      for (const name of old.keys()) {
        if (!sections.some(s => s.name === name)) {
          sections.push({ name, order, text: retirement(name), interpolate: false, retire: true })
        }
      }
      return { ...view, sections }
    }, { prepend: true })
  }, 'ptc-tool-registry.sdk-updates')
}
