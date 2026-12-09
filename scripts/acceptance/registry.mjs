/**
 * 场景注册表（供 B/C/D 各套件注册，避免 runner 直接依赖某个场景文件）。
 *
 * 默认纳入规则（写死在这里，报告与 --list 都按同一规则显示）：
 * - suite 'B'：默认运行（`--offline` 不带 `--suite/--scenario` 时）；
 * - suite 'C'：**默认不运行**，必须 `--suite=C` 或 `--scenario=C-xx` 显式选择；
 * - suite 'D'：默认不运行，且通常返回 not-covered；只有显式选择才会执行；
 * - suite 'E'（T9 提醒查询/取消，R-07/R-08）：默认不运行，必须 `--scenario=E-xx`
 *   或 `--suite=E` 显式选择。它复用真实 `schedule_list` / `schedule_cancel` 策略，
 *   单列成显式套件是为了保持 B01–B18 默认矩阵的项数与门槛结论不被改变。
 *
 * 原因：B 是离线可靠性门槛；C 依赖 presence 开启，E 是提醒管理的定向离线证据；
 * 混进默认矩阵会让“B 全绿”这句话变得不准确。默认值在这里是单一事实源。
 */
export const DEFAULT_SUITES = Object.freeze(['B']);
export const ALL_SUITES = Object.freeze(['B', 'C', 'D', 'E']);

const SCENARIOS = [];

/**
 * 注册一个场景。
 * @param {{
 *   id: string, title: string, suite?: 'B'|'C'|'D',
 *   default?: boolean, timeoutMs?: number,
 *   probe?: () => Promise<{covered:boolean, reason?:string}>,
 *   run: (context:object) => Promise<void>
 * }} definition
 */
export function defineScenario(definition) {
  if (!definition || typeof definition !== 'object') throw new TypeError('scenario definition must be an object');
  if (typeof definition.id !== 'string' || !definition.id) throw new TypeError('scenario.id is required');
  if (typeof definition.title !== 'string' || !definition.title) throw new TypeError('scenario.title is required');
  if (typeof definition.run !== 'function') throw new TypeError('scenario.run is required');
  const suite = definition.suite === undefined ? 'B' : definition.suite;
  if (!ALL_SUITES.includes(suite)) throw new TypeError(`scenario.suite must be one of ${ALL_SUITES.join('/')}: ${definition.id}`);
  if (SCENARIOS.some((scenario) => scenario.id === definition.id)) throw new Error(`duplicate scenario id: ${definition.id}`);
  const scenario = {
    suite,
    default: definition.default === undefined ? DEFAULT_SUITES.includes(suite) : definition.default === true,
    timeoutMs: 20000,
    ...definition,
    suite,
  };
  SCENARIOS.push(scenario);
  return scenario;
}

export function getScenario(id) {
  return SCENARIOS.find((scenario) => scenario.id === id) || null;
}

export function listScenarios() {
  return SCENARIOS.slice();
}

export function defaultScenarios() {
  return SCENARIOS.filter((scenario) => scenario.default === true);
}

export function scenariosBySuite(suite) {
  return SCENARIOS.filter((scenario) => scenario.suite === suite);
}
