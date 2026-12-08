export {
  ARIA_ROLES,
  SCENARIO_ACTIONS,
  SCENARIO_FORMAT_VERSION,
  SCENARIO_LIMITS,
  ScenarioDocumentSchema,
  ScenarioSchema,
  SelectorSchema,
  StepSchema,
  urlProblem,
  type Scenario,
  type ScenarioDocument,
  type Selector,
  type Step,
  type StepAction,
} from "./schema.js";
export {
  parseScenario,
  parseScenarioDocument,
  readScenarioEnvelope,
  type ParseOptions,
  type ParseResult,
} from "./parse.js";
