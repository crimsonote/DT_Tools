#!/usr/bin/env node
// 作用：把 CLI 参数交给外部中间层入口；不实现调度、策略或网络逻辑。

import { runCli } from '../src/cli.js';

const argv = process.argv.slice(2);
runCli(argv)
  .then((code) => {
    if (typeof code === 'number' && code !== 0) process.exitCode = code;
  })
  .catch((err) => {
    process.stderr.write(`dttool 运行失败：${err?.stack || err}\n`);
    process.exitCode = 1;
  });
