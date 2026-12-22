export type Agent = 'agy' | 'codex' | 'claude'
export type ProviderSpec = {
  agent: Agent
  model: string
  effort: string
  path: string
  version: string
  source: string
  signature: string
}
export type Template = 'auto' | 'parallel' | 'cross-review'
export interface Settings {
  models: Record<Agent, string>
  efforts: Record<Agent, string>
  roles: {
    developer: 'codex' | 'claude'
    specialist: 'codex' | 'claude'
    reviewer: Agent
    finalizer: 'codex' | 'claude'
  }
  specialties: Record<Agent, string[]>
  parallelism: number
  writers: number
  rounds: number
  minutes: number
  calls: number
  tokens: number
}
export interface Job {
  id: string
  title: string
  spec: string
  agent: Agent
  paths: string[]
  readPaths: string[]
  dependsOn: string[]
  reason: string
  readOnly: boolean
}
export interface Command {
  argv: string[]
  exe: string
  signature: string
  scriptDigest: string
  scripts?: string[]
}
export interface Plan {
  project: string
  base: string
  goal: string
  strategy: string
  acceptance: string[]
  template: Template
  planner: string
  tasks: Job[]
  tests: Command[]
  created: number
  settings: Settings
  providers: Partial<Record<Agent, ProviderSpec>>
  delivery: string
  treeRoot: string
  dirty: boolean
  compareBase?: boolean
  startState?: string
}
export type TaskState = 'queued' | 'running' | 'ready' | 'done' | 'blocked' | 'skipped' | 'failed'
export interface Task extends Job {
  state: TaskState
  kind: 'plan' | 'baseline' | 'dev' | 'integrate' | 'test' | 'review' | 'fix' | 'verify' | 'signoff'
  round: number
  attempts: number
  dispatch?: string
  branch?: string
  tree?: string
  base?: string
  commit?: string
  merged?: string
  started?: number
  ended?: number
  result?: Result
  passed?: boolean
  error?: string
  diff?: string
  session?: string
  inputClosed?: boolean
  settledDecisions?: { question: string; decision: string }[]
  testedCommit?: string
  reviewedCommit?: string
  reviewProof?: string
  handoff?: {
    commit: string
    target: 'fix' | 'signoff'
    bytes: number
    available: number
    identity: string
    artifacts: string[]
  }
  testResults?: { id: string; exit: number; passed: boolean }[]
}
export interface TokenUsage {
  total: number
  input?: number
  output?: number
  cached?: number
  cacheRead?: number
  cacheCreation?: number
  reasoning?: number
}
export interface ModelTurn {
  call: number
  started: number
  ended?: number
  estimate: number
  durationEstimate: number
  contextMode?: 'full' | 'delta'
  // Confirmed UTF-8 application payloads, excluding CLI protocol framing.
  promptBytes?: number
  steerBytes?: number
  estimatedInputTokens?: number
  reported: TokenUsage | null
}
export interface BudgetForecast {
  previousTokens?: number
  nextTokens: number
  inFlightTokens: number
  tailTokens: number
  tailCalls: number
  nextMs: number
  inFlightMs: number
  tailMs: number
}
export interface DecisionGate {
  kind: 'task' | 'budget'
  run: string
  task: string
  dispatch?: string
  attempt: number
  leaseTag: string
  plan: string
  code: string
  question: string
  options: { id: string; label: string }[]
  expires: number
  digest: string
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'
  choice?: string
  settled?: number
  by?: string
  stopDigest?: string
  call?: number
  used?: number
}
export interface BudgetStop {
  ticket?: string
  leaseTag?: string
  kind: 'soft' | 'hard'
  dimension: 'calls' | 'tokens' | 'minutes'
  at: number
  reason: string
  task?: string
  dispatch?: string
  forecast?: BudgetForecast
}
export interface WriteStep {
  name: string
  at: number
  remove: number
  insert: string
}
export interface WriteFile {
  name: string
  prior: string
  after: string
  mode: string
  before: string
  blob: string
}
export interface WriteTarget {
  tree: string
  commit: string
}
export interface WriteIntent {
  intent: string
  seal: string
  files: WriteFile[]
  replay: string
  steps?: WriteStep[]
  mail: string[]
  target?: WriteTarget & { proof: string }
  published?: string
  result?: string
}
export interface Dispatch {
  id: string
  task: string
  write?: WriteIntent
  leaseTag?: string
  child?: {
    phase: 'not-started' | 'starting' | 'running' | 'exited'
    dispatch: string
    task: string
    leaseTag: string
    call?: number
    pid?: number
  }
  gateDigest?: string
  started: number
  ended?: number
  pid?: number
  retired?: boolean
  outcome?: string
  model?: string
  preflightMatched?: boolean
  cliReportedProvider?: string
  // Legacy dispatches copied these two values from the approved plan.
  source?: string
  version?: string
  usage: number
  turns?: ModelTurn[]
  job?: string
}
export type RunState =
  | 'pending'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'blocked'
  | 'stopping'
  | 'stopped'
  | 'delivered'
export interface Run {
  id: string
  plan: Plan
  hash: string
  state: RunState
  updated: number
  created: number
  tasks: Task[]
  gate?: { code: string; expires: number; digest: string; reason: string; supplement?: boolean }
  rechecked?: number
  gitEvidence?: string
  approved?: { at: number; digest: string; by: string }
  owner?: { pid: number; nonce: string; heartbeat: number }
  releasedLeaseTag?: string
  releasedOwnerPid?: number
  started?: number
  elapsed: number
  clock?: number
  finished?: number
  calls: number
  tokens: number
  budget?: {
    warned?: string[]
    stop?: BudgetStop
    permit?: { task: string; dispatch: string; digest: string; stop: BudgetStop }
  }
  gates?: DecisionGate[]
  gateWait?: boolean
  qualityBlocked?: boolean
  mergeIntent?: {
    task: string
    dispatch: string
    commit: string
    before: string
    event: string
  }
  head?: string
  tree?: string
  reason?: string
  dispatches: Dispatch[]
  stats?: string
  report?: string
  touched: string[]
  baseline?: string
  blockers?: string[]
  phase?: string
}
export type Severity = 'blocking' | 'major' | 'minor' | 'info'
export interface Result {
  kind: 'result' | 'inspect' | 'question' | 'decision'
  summary: string
  verdict: 'pass' | 'changes' | 'blocked'
  edits: { path: string; find: string; replace: string }[]
  findings: { severity: Severity; file: string; line: number; detail: string; evidence: string }[]
  reads: { path: string; start: number; lines: number }[]
  messages: { to: string; body: string; type: 'question' | 'note' | 'reply' }[]
}
export interface EventRow {
  seq: number
  run: string
  time: number
  task: string
  dispatch: string
  type: string
  sender: string
  recipient: string
  text: string
  artifact: string
  id: string
  replyTo: string
  receipt: string
  receivedBy?: string
}
export interface Artifact {
  id: string
  run: string
  task: string
  dispatch: string
  kind: string
  bytes: number
  sha: string
  time: number
}
export interface Notice {
  task?: string
  dispatch?: string
  sender?: string
  to?: string
  ref?: string
  id?: string
  replyTo?: string
  receipt?: string
}
export interface Live {
  pid?: number
  result: Promise<{ data: unknown; usage: number | null; model: string; session: string; source?: string }>
  send: (message: string) => Promise<boolean>
  interrupt: () => void
  cancel: () => void
}
export interface Invocation {
  spec: ProviderSpec
  cwd: string
  prompt: string
  schema: object
  timeout: number
  session?: string
  onUsage?: (usage: TokenUsage) => void
  emit: (type: string, message: string) => void
}
export interface Adapter {
  agent: Agent
  capabilities: { steer: boolean; resume: boolean; schema: boolean }
  probe: (spec: ProviderSpec) => Promise<string>
  start: (request: Invocation) => Live
  resume: (request: Invocation, session: string) => Live
}
export type Json = Record<string, any>
