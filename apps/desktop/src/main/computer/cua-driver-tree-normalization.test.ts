import { describe, expect, it } from 'vitest'
import { parseComputerTreeText } from './computer-use-tree-text'
import { normalizeCuaTreeText, parseCuaElementRecords } from './cua-driver-tree-normalization'

// cua-driver 树文本整形（0.73.0 起 `tree_markdown` 会保留无索引命名分组行，
// 如 `AXGroup (Notifications alt+T)`；见 docs/dev/PROGRESS.md「CuaDriver 升版
// 0.46.1 → 0.73.0」）。

describe('normalizeCuaTreeText', () => {
  it('索引行转 tab 缩进 + 行首数字，无索引分组行原样保留', () => {
    const markdown = [
      '- [0] AXWindow "Demo" [actions=[raise]]',
      '  - AXGroup "Sidebar"',
      '    - [1] AXButton "Open" [actions=[press]]',
      '    - [2] AXStaticText = "Ready"'
    ].join('\n')

    const normalized = normalizeCuaTreeText(markdown)

    expect(normalized.split('\n')).toEqual([
      '0 AXWindow "Demo" [actions=[raise]]',
      '  - AXGroup "Sidebar"',
      '\t\t1 AXButton "Open" [actions=[press]]',
      '\t\t2 AXStaticText = "Ready"'
    ])
    // 无索引分组行必须留在原地（挂在前一个索引元素下由解析器负责）。
    expect(normalized).toContain('AXGroup "Sidebar"')
  })

  it('整形结果能被 computer-use-tree-text 解析器切成元素块', () => {
    const markdown = [
      '- [0] AXWindow "Demo"',
      '  - AXGroup (Notifications alt+T)',
      '    - [1] AXButton "Open"',
      '      - AXGroup "Toolbar"',
      '    - [2] AXButton "Close"'
    ].join('\n')

    const parsed = parseComputerTreeText(normalizeCuaTreeText(markdown))

    expect(parsed.elements.map((element) => element.index)).toEqual([0, 1, 2])
    // 无索引行不产生新元素，只作为上一元素块的附加行（tree diff 依赖这一点）。
    expect(parsed.elements[0]!.lines).toContain('  - AXGroup (Notifications alt+T)')
    expect(parsed.elements[1]!.lines).toContain('      - AXGroup "Toolbar"')
  })

  it('整形失败（上游换渲染格式）时原样返回', () => {
    const raw = 'AXWindow "Demo"\n  AXButton "Open"'
    expect(normalizeCuaTreeText(raw)).toBe(raw)
    expect(normalizeCuaTreeText('')).toBe('')
  })
})

describe('tree_markdown → 元素表和 index 可寻址性', () => {
  it('截断快照里树文本的索引集与 element 表一致（上游保证 markdown / elements 同步截断）', () => {
    // get_window_state 输入 schema：`markdown and elements truncate together`；
    // 0.73 起 max_elements 同时计入无索引分组行，这里钉住「树里出现的索引一定
    // 能在 element 表查到 token」——否则模型拿到的索引点击时会直接 stale。
    const structured = {
      snapshot_id: 'snap-1',
      truncated: true,
      element_count: 3,
      returned_element_count: 3,
      total_element_count: 812,
      elements: [
        { element_index: 0, element_token: 'snap-1:0', role: 'AXWindow' },
        { element_index: 1, element_token: 'snap-1:1', role: 'AXButton' },
        { element_index: 2, element_token: 'snap-1:2', role: 'AXButton' }
      ],
      tree_markdown: [
        '- [0] AXWindow "Demo"',
        '  - AXGroup "Toolbar"',
        '    - [1] AXButton "Open"',
        '    - [2] AXButton "Close"'
      ].join('\n')
    }

    const parsed = parseComputerTreeText(normalizeCuaTreeText(structured.tree_markdown))
    const records = parseCuaElementRecords(structured)

    expect(parsed.elements.map((element) => element.index)).toEqual([...records.keys()])
    for (const element of parsed.elements) {
      expect(records.get(element.index)!.token).toMatch(/^snap-1:/u)
    }
  })
})

describe('parseCuaElementRecords', () => {
  it('索引 / token / role 齐全才入表，frame 缺字段时为 null', () => {
    const records = parseCuaElementRecords({
      elements: [
        { element_index: 0, element_token: 'snap:0', role: 'AXWindow', label: 'Demo', frame: { x: 1, y: 2, w: 3, h: 4 }, actions: ['press', 42] },
        { element_index: 1, element_token: 'snap:1', role: 'AXButton', frame: { x: 1, y: 2 } },
        { element_index: 2, role: 'AXButton' },
        { element_index: '3', element_token: 'snap:3', role: 'AXButton' }
      ]
    })

    expect([...records.keys()]).toEqual([0, 1])
    expect(records.get(0)!.actions).toEqual(['press'])
    expect(records.get(1)!.frame).toBeNull()
  })

  it('没有 elements（0.73 的 tree_format 变体）时返回空表而不抛', () => {
    expect(parseCuaElementRecords({}).size).toBe(0)
    expect(parseCuaElementRecords({ elements: null }).size).toBe(0)
  })
})
