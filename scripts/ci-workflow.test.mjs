/**
 * CI 配置的结构断言。
 *
 * 这是**结构检查**：只证明工作流文件写了什么，不证明 GitHub 上真的跑过、也不证明
 * 分支保护已开启。远端状态只能看仓库设置，不能由本地测试代替。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'ci.yml');

const read = () => fs.readFileSync(WORKFLOW, 'utf8');

test('CI 工作流存在且跑统一入口', () => {
  assert.equal(fs.existsSync(WORKFLOW), true, '缺少 .github/workflows/ci.yml');
  const text = read();
  assert.match(text, /npm run verify/, '必须调用统一入口，而不是另造命令集合');
  assert.match(text, /runs-on: windows-latest/, '首版只承诺本机验证过的平台');
  assert.match(text, /permissions:\s*\n\s*contents: read/, '最小权限：只读内容');
});

test('聚合结果只在必需 job 成功时通过', () => {
  const text = read();
  assert.match(text, /aggregate:/, '必须有稳定的聚合结果 job');
  assert.match(text, /needs:\s*\[verify\]/, '聚合 job 依赖 verify');
  assert.match(text, /if:\s*always\(\)/, '取消/跳过也要进聚合，否则会伪装成功');
  assert.match(text, /!= "success"/, '必须显式把取消与失败判为失败');
});

test('没有静默允许失败，也没有未说明的依赖安装', () => {
  const text = read();
  assert.equal(/continue-on-error:\s*true/.test(text), false, '必需 job 不得 allow-failure');
  // 只看真正会执行的 run: 行，注释里讨论"为什么不用 npm ci"不算安装步骤。
  const runSteps = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('run:'));
  const installs = runSteps.filter((line) => /\bnpm (ci|install)\b/.test(line));
  assert.deepEqual(installs, [], '离线门禁不装依赖；要装必须同时提交锁文件');
});
