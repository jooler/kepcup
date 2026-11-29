// D145 M2（P0-1 审查修正）：必须是第一条 import——pi 的 bundled-node 开关在
// pi-coding-agent 模块体内被捕获（见 ./pi-bundled-node-flag.ts），任何更晚的
// 置位（包括引擎 bootstrap）都来不及。ES import 按声明序求值，esbuild 保序。
import './pi-bundled-node-flag.js';
import { startCoreProcess } from '@kepcup/core';

startCoreProcess({
  appVersion: process.env['KEPCUP_APP_VERSION'],
  exitOnShutdown: true,
});
