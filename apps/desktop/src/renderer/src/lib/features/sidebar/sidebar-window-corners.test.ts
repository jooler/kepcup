import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WINDOW_CORNER_RADIUS_PX, windowCornerRadiusPx } from './sidebar-window-corners';

/**
 * 左栏右侧（右上 / 右下）窗口圆角：半径跟随宿主系统窗口默认圆角，圆角处露出
 * 右侧内容区背景 --background（左栏看起来像盖在内容区上层的圆角面板）。
 * 这里守半径常量的平台取值，以及 AppSidebar 根元素与 app.css 的接线。
 */
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const readPath = (p: string): string => readFileSync(p, 'utf8');
const sidebar = read('./AppSidebar.svelte');

/** 取 class 属性值里包含 needle 的那个静态 class="..." 的值。 */
function classAttrContaining(source: string, needle: string): string {
  for (const m of source.matchAll(/class="([^"]*)"/g)) {
    const cls = m[1];
    if (cls !== undefined && cls.includes(needle)) return cls;
  }
  throw new Error(`找不到包含 ${needle} 的 class="..." 属性`);
}

/** 取组件文件里承载固定层 class 的那一行的 z 值：只认同行含 fixed 与 z-N（或 z-[N]）的 class，避开注释。 */
function fixedLayerZ(rel: string): number {
  for (const line of read(rel).split('\n')) {
    if (!/\bfixed\b/.test(line)) continue;
    const z = line.match(/\bz-(\d+)\b/) ?? line.match(/\bz-\[(\d+)\]/);
    if (z?.[1] !== undefined) return Number(z[1]);
  }
  throw new Error(`找不到 ${rel} 里带 fixed 与 z-N 的 class 行`);
}

function wedgeZIndex(): number {
  const shared = ruleBody(
    cssRules,
    '.sidebar-window-corners::before, .sidebar-window-corners::after',
  );
  const z = Number(shared.match(/z-index:\s*(\d+)/)?.[1]);
  if (!Number.isFinite(z)) throw new Error('楔形覆层缺少 z-index');
  return z;
}

/** 递归列出 dir 下所有 .svelte 文件。 */
function svelteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...svelteFiles(full));
    else if (entry.name.endsWith('.svelte')) out.push(full);
  }
  return out;
}
const css = read('../../../app.css');
/** 去掉注释后的规则文本：ruleBody 只需按规则块解析，注释里的文字不算选择器。 */
const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取 app.css 里选择器列表恰好等于 selectorList 的那条规则的声明体（列表可多行）。 */
function ruleBody(source: string, selectorList: string): string {
  const wanted = selectorList.split(',').map((s) => s.trim());
  for (const match of source.matchAll(/^([^{}@]+)\{([^{}]*)\}/gm)) {
    const rawSelectors = match[1];
    const body = match[2];
    if (rawSelectors === undefined || body === undefined) continue;
    const selectors = rawSelectors.split(',').map((s) => s.trim());
    if (selectors.length === wanted.length && selectors.every((s, i) => s === wanted[i])) {
      return body;
    }
  }
  throw new Error(`找不到规则 ${selectorList}`);
}

describe('左栏窗口圆角：平台半径常量', () => {
  it('按宿主 OS 取系统窗口圆角（darwin 14 / win32 8 / linux 0）', () => {
    expect(WINDOW_CORNER_RADIUS_PX.darwin).toBe(14);
    expect(WINDOW_CORNER_RADIUS_PX.win32).toBe(8);
    expect(windowCornerRadiusPx('darwin')).toBe(14);
    expect(windowCornerRadiusPx('win32')).toBe(8);
    expect(windowCornerRadiusPx('linux')).toBe(0);
  });

  it('web / 未知 / 缺省平台不做圆角', () => {
    expect(windowCornerRadiusPx('web')).toBe(0);
    expect(windowCornerRadiusPx('freebsd')).toBe(0);
    expect(windowCornerRadiusPx('')).toBe(0);
    expect(windowCornerRadiusPx(undefined)).toBe(0);
    expect(windowCornerRadiusPx(null)).toBe(0);
  });
});

describe('左栏窗口圆角：AppSidebar 接线（静态守卫）', () => {
  it('根元素按 osPlatform 注入圆角半径，窄屏不做圆角', () => {
    expect(sidebar).toContain("from './sidebar-window-corners'");
    expect(sidebar).toContain(
      'const windowCornerRadius = $derived(narrow ? 0 : windowCornerRadiusPx(window.kepcup?.osPlatform));',
    );
  });

  it('根元素仅在半径 > 0 时挂 sidebar-window-corners，原有布局类不动', () => {
    const rootStart = sidebar.indexOf('<Sidebar.Root');
    expect(rootStart).toBeGreaterThan(-1);
    // 开标签以换行 + `>` 结束（class 表达式里的 `>` 不算标签结束）。
    const rootTag = sidebar.slice(rootStart, sidebar.indexOf('\n>', rootStart) + 2);
    expect(rootTag).toContain('collapsible="none"');
    expect(rootTag).toContain('data-testid="sidebar"');
    // 布局 / 拖拽 / 分隔线类保持不变；圆角纯视觉附加。
    expect(rootTag).toContain('app-drag relative border-r');
    expect(rootTag).toContain("'sidebar-window-corners'");
    expect(rootTag).toContain('windowCornerRadius > 0');
    expect(rootTag).toContain('style="--sidebar-window-corner-radius: {windowCornerRadius}px"');
  });
});

describe('左栏窗口圆角：app.css 规则（静态守卫）', () => {
  it('右上 / 右下两角按注入半径裁圆角', () => {
    const body = ruleBody(cssRules, '.sidebar-window-corners');
    expect(body).toContain('border-top-right-radius: var(--sidebar-window-corner-radius, 0px);');
    expect(body).toContain('border-bottom-right-radius: var(--sidebar-window-corner-radius, 0px);');
  });

  it('楔形覆层：绝对定位、不挡交互、z-index 高于栏内内容低于全屏遮罩，颜色取右侧内容区背景', () => {
    const shared = ruleBody(
      cssRules,
      '.sidebar-window-corners::before, .sidebar-window-corners::after',
    );
    expect(shared).toContain('position: absolute;');
    expect(shared).toContain('pointer-events: none;');
    expect(shared).toContain('z-index: 30;');
    expect(shared).toContain('width: var(--sidebar-window-corner-radius, 0px);');
    expect(shared).toContain('height: var(--sidebar-window-corner-radius, 0px);');

    const top = ruleBody(cssRules, '.sidebar-window-corners::before');
    expect(top).toContain('top: 0;');
    expect(top).toContain('right: -1px;');
    expect(top).toContain('circle at 0 100%');
    expect(top).toContain('var(--background)');

    const bottom = ruleBody(cssRules, '.sidebar-window-corners::after');
    expect(bottom).toContain('bottom: 0;');
    expect(bottom).toContain('right: -1px;');
    expect(bottom).toContain('circle at 0 0');
    expect(bottom).toContain('var(--background)');
  });

  it('楔形层级低于全屏遮罩 / 弹框层（遮罩打开时两角一并压暗，不再漏出亮底）', () => {
    const wedgeZ = wedgeZIndex();
    // 高于栏内内容（徽标 / 行 z-10、更新圆钮覆层 z-20）。
    expect(wedgeZ).toBeGreaterThan(20);
    // 低于全屏遮罩 / 弹框层（dialog / sheet 的 Overlay + Content 均为 z-50；
    // 覆盖层如 BotDetailOverlay、面板 backdrop 为 z-40）——否则遮罩盖不住楔形。
    for (const rel of [
      '../../components/ui/dialog/dialog-overlay.svelte',
      '../../components/ui/dialog/dialog-content.svelte',
      '../../components/ui/sheet/sheet-overlay.svelte',
      '../../components/ui/sheet/sheet-content.svelte',
    ]) {
      expect(wedgeZ, rel).toBeLessThan(fixedLayerZ(rel));
    }
    expect(wedgeZ).toBeLessThan(40);
  });

  it('renderer 下所有全屏 fixed inset-0 遮罩的 z-index 均高于楔形层', () => {
    const wedgeZ = wedgeZIndex();
    const srcDir = fileURLToPath(new URL('../../..', import.meta.url));
    const overlays: { file: string; z: number }[] = [];
    for (const file of svelteFiles(srcDir)) {
      for (const line of readPath(file).split('\n')) {
        if (!/\bfixed\b/.test(line) || !/\binset-0\b/.test(line)) continue;
        const z = line.match(/\bz-(\d+)\b/) ?? line.match(/\bz-\[(\d+)\]/);
        if (z?.[1] !== undefined) overlays.push({ file, z: Number(z[1]) });
      }
    }
    // 现有 dialog / sheet / 侧栏面板 / 灯箱 / 附件 / 引导等 15+ 处；扫描失效（匹配不到）时别静默通过。
    expect(overlays.length).toBeGreaterThanOrEqual(5);
    expect(overlays.filter((o) => o.z <= wedgeZ)).toEqual([]);
  });

  it('调宽手柄高亮线按圆角半径上下内缩，不伸进圆角楔形区', () => {
    // 楔形层（z-30）已低于手柄（z-50）：高亮线若仍 inset-y-0 整条高，hover 时
    // 会横穿圆角；上下内缩同一半径后只画在 border-r 的直线段（无圆角时为 0）。
    const cls = classAttrContaining(sidebar, 'top-[var(--sidebar-window-corner-radius,0px)]');
    expect(cls).toContain('top-[var(--sidebar-window-corner-radius,0px)]');
    expect(cls).toContain('bottom-[var(--sidebar-window-corner-radius,0px)]');
    expect(cls).toContain('right-0');
    expect(cls).toContain('w-px');
    // 不再整条贴满高度（inset-y-0 / top-0 / bottom-0 任一都会伸进圆角）。
    expect(cls).not.toMatch(/\binset-y-0\b/);
    expect(cls).not.toMatch(/\btop-0\b/);
    expect(cls).not.toMatch(/\bbottom-0\b/);
  });

  it('不把 --background 铺到侧栏父容器（保留 macOS vibrancy / Win 亚克力衬底）', () => {
    expect(css).not.toMatch(/sidebar-wrapper[^{]*\{[^}]*background/);
  });
});
