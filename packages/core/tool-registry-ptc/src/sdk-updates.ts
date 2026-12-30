/** Append changed groups of PTC declarations over the Session's original SDK. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { PtcToolRegistry } from './index.ts'

const SDK = 'tools:sdk'
const GROUP = 'tools:sdk:inc:g'
const GROUP_NAME = /^tools:sdk:inc:g(?:[0-2]\d|3[01])$/u
const TOOL = '\n\nAvailable `run_code` tool '
const FENCE = '\n```'
const STATUS = '\n\nCurrent tool status\n\n'
const CONTEXT = 'tools:sdk:availability'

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

function previousBindings(prior: string, label: string): Binding[] | undefined {
  if (!prior.startsWith(label + ' ')) return
  const first = prior.indexOf(TOOL)
  if (first < 0) return []
  const footer = prior.indexOf(STATUS, prior.lastIndexOf(FENCE) + FENCE.length)
  return bindings(prior.slice(first, footer < 0 ? undefined : footer))
}

function availability(before: readonly Binding[], after: readonly Binding[], restoring: boolean): string {
  const old = new Map(before.map(entry => [entry.name, entry.text]))
  const live = new Set(after.map(entry => entry.name))
  const lines: string[] = []
  for (const { name } of before) {
    if (!live.has(name)) lines.push(`${name} is unavailable in the run_code SDK.`)
  }
  for (const { name, text } of after) {
    if (!old.has(name)) {
      const state = restoring ? 'available again' : 'now available'
      lines.push(`${name} is ${state} in the run_code SDK.`)
    } else if (old.get(name) !== text) {
      lines.push(`${name} is available in the run_code SDK. Use its signature above.`)
    }
  }
  return lines.join('\n')
}

// The runtime context is a snapshot, not an event. Compare with the original
// SDK so a retry or replay renders the same rows after a group is committed.
function groupAvailability(id: string, initial: readonly Binding[], current: readonly Binding[]): string {
  const missing = new Set(initial.map(entry => entry.name))
  const rows = [`## Group ${id}: current tool availability`, '', '| Tool | Available? |', '|---|---|']
  for (const { name } of current) {
    rows.push(`| ${name} | true |`)
    missing.delete(name)
  }
  for (const name of missing) rows.push(`| ${name} | false |`)
  return rows.join('\n')
}

function retirement(name: string): string {
  return `Disregard all updates to run_code group ${name.slice(GROUP.length)}. Follow the current SDK.`
}

// Admission compares each captured contribution with the committed one.
// Keep every outstanding override in the capture so a compaction between
// assembly and retry can rebuild from the baseline and the active groups.
function changes(original: Section, current: Section, old: ReadonlyMap<string, string>, count: number) {
  const base = partition(original.text, count)
  const next = partition(current.text, count)
  if (!base || !next || base.guide !== next.guide) return
  const updates: Section[] = []
  const active: string[] = []
  for (const [i, list] of next.groups.entries()) {
    const initial = base.groups[i] ?? []
    const id = String(i).padStart(2, '0')
    const name = GROUP + id
    const prior = old.get(name)
    const restore = initial.length === list.length && list.every((entry, j) => entry.text === initial[j]?.text)
    if (restore && !prior) continue
    const label = `[run_code group ${id}/${count}]`
    const previous = prior ? previousBindings(prior, label) : initial
    if (!previous) return
    const declarations = list.map(entry => entry.text).join('')
    const scope = list.length ? 'Use these declarations for this group.' : 'This group is empty.'
    const state = availability(restore ? previous : initial, list, restore)
    if (!restore) active.push(groupAvailability(id, initial, list))
    const footer = state && STATUS + state
    const text = `${label} ${scope} Ignore earlier versions of this group.${declarations}${footer}`
    const section = { name, order: current.order, interpolate: false, text }
    if (restore) {
      updates.push({ ...section, retire: true })
    } else if (!prior) {
      updates.push(section)
    } else {
      // Keep the committed text independent of the previous step. Only the
      // transition notice mentions a removed addition or a returning original.
      const baseline = new Map(initial.map(entry => [entry.name, entry.text]))
      const live = new Set(list.map(entry => entry.name))
      const seen = new Map(previous.map(entry => [entry.name, entry.text]))
      const removed = previous.filter(entry => !baseline.has(entry.name) && !live.has(entry.name))
      const returned = list.filter(entry => baseline.get(entry.name) === entry.text && seen.get(entry.name) !== entry.text)
      const notices = returned.map(({ name }) => seen.has(name)
        ? `${name} uses its original signature again. See its declaration below.`
        : `${name} is available again in the run_code SDK.`)
      updates.push({ ...section, replacement: [availability(removed, [], true), ...notices].filter(Boolean).join('\n') })
    }
  }
  return { updates, active }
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
        const delta = changes(original, sdk, old, count)
        if (delta) {
          sections[sections.indexOf(sdk)] = { ...sdk, text: original.text }
          // The snapshot follows the model-switch notice. Include unchanged
          // neighbors so the change notices cannot look like an allowlist.
          const contexts = [...view.contexts]
          if (delta.active.length && !contexts.some(entry => entry.name === CONTEXT)) {
            const text = delta.active.join('\n\n')
              + '\n\nThe previous SDK is out of date. Apply these changes before using tools or describing the current SDK.'
            contexts.push({ name: CONTEXT, text, interpolate: false })
          }
          return { ...view, contexts, sections: [...sections, ...delta.updates] }
        }
      }
      // On a configuration change the host can omit a byte-identical SDK.
      // Restore those groups using the original partition in that case.
      if (original?.text === sdk.text && old.size && !sections.some(s => old.has(s.name))) {
        const prior = old.values().next().value
        const previousCount = Number(prior?.match(/^\[run_code group \d\d\/(\d{1,2})\]/u)?.[1])
        if (previousCount > 0 && previousCount <= 32) {
          const notices = changes(original, sdk, old, previousCount)
          if (notices?.updates.length === old.size) return { ...view, sections: [...sections, ...notices.updates] }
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
