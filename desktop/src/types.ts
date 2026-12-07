export type Tool = "codex" | "claude";
export type AccountProduct = Tool | "cursor" | "antigravity";
export interface AccountQuota {
  name: string;
  buckets: { id: string; window: string | null; remainingFraction: number | null; remainingAmount: number | null; resetsAt: string | null }[];
}
export type Status =
  "signed_in" | "signed_out" | "installed" | "unavailable" | "not_found";
export interface Observation {
  eventID: string;
  tool: AccountProduct;
  status: Status;
  login: string;
  plan: string;
  version: string;
  observedAt: string;
  confirmedAt?: string;
  custodyID?: string;
  cachedIdentity?: boolean;
  localAccountId?: string;
  claudeCodeLogin?: "sign_in" | "install";
  manualLogout?: string;
  verifiedLogout?: string;
  quota?: AccountQuota[];
}
export interface DeviceSubscriptionDates {
  eventId: string;
  purchased: string | null;
  expiry: string | null;
}
export interface DeviceState {
  url: string;
  host: string;
  userLabel: string;
  system: string;
  name: string;
  lastSync: string;
  pending: number;
  pendingUsage: number;
  reports: Observation[];
  subscriptions: DeviceSubscriptionDates[];
  reportedAccountIds: string[];
  registeredAccountIds: string[];
  approvedAccountIds: string[];
  blockedReports: string[];
  issue: string;
  busy: boolean;
}
export interface InventoryRow {
  InstallID: string;
  DeviceID?: string;
  Surface?: string;
  Provider?: string;
  AgentVersion?: string;
  ToolVersion?: string;
  AccountRetired?: boolean;
  InactiveBinding?: boolean;
  ObservationID?: string | null;
  PriorCustody?: boolean;
  LoginBlocked?: boolean;
  ConfirmedAt?: string | null;
  EmployeeNo: string;
  Name: string;
  Host: string;
  OS: string;
  UserLabel: string;
  LastSync: string | null;
  Tool: string | null;
  Status: Status | null;
  Login: string | null;
  Plan: string | null;
  ObservedAt: string | null;
}
export type DeviceLogoutOutcome =
  "verified" | "account_changed" | "unverified" | "manual_required" | "failed";
export interface DeviceLogoutTask {
  requestId: string;
  tool: Tool;
  login: string;
}
export interface DeviceLogoutStatus {
  id: string;
  deviceId: string;
  device: string;
  installId: string;
  requestedAt: string;
  status: DeviceLogoutOutcome | "queued" | "running" | "expired" | "custody_changed" | "device_inactive" | "cancelled";
}
export interface DeviceLogoutIdentity {
  provider: string;
  login: string;
}
export interface PersonInput {
  no: string;
  name: string;
  job: string;
  joined: string;
}
export interface PersonRecord extends Omit<PersonInput, "job"> {
  id: number;
  job: string | null;
  left: string | null;
  offboarded: boolean;
  accessRole: "employee" | "admin";
  hasAccess: boolean;
}
export type EmployeePage = "我的设备" | "我的账号" | "个人信息";
export interface EmployeeChoice {
  no: string;
  name: string;
  hasPassword: boolean;
}
export interface EmployeeProfile {
  id: number;
  no: string;
  name: string;
  job: string;
  device: "unassigned" | "mine" | "review";
  custodyId: string | null;
  assignedAccounts: { providerCode: string; login: string }[] | null;
  devices: { id: number; name: string; os: string | null; local: boolean; lastSync: string | null }[];
}
export type PersonAccessRole = "employee" | "admin" | "revoke";
export interface PersonalAccounts {
  name: string;
  accounts: {
    provider: string;
    login: string;
    tool: string | null;
    plan: string | null;
    purchased: string | null;
    expiry: string | null;
    devices: string[];
  }[];
}
export type ChecklistState = "in_progress" | "done" | "cancelled";
export interface ChecklistItem {
  id: number;
  kind: string;
  state: "open" | ChecklistState;
  receiverId: number | null;
  receiver: string | null;
  assignee: string | null;
  closedAt: string | null;
  deviceId: number | null;
  device: string | null;
  account: string | null;
  provider: string | null;
  tool: string | null;
  subscriptionId: number | null;
  subscription: string | null;
  plan: string | null;
}
export interface DeviceInput {
  expectedPersonId?: number;
  label: string;
  asset: string;
  os: string;
  personId: number;
}
export interface DeviceRecord extends Omit<
  DeviceInput,
  "asset" | "personId" | "os"
> {
  id: number;
  asset: string | null;
  os: string | null;
  personId: number | null;
  personName: string | null;
  personNo: string | null;
  retiredOn: string | null;
  retired: boolean;
  bound: boolean;
  lastSync: string | null;
}
export interface DirectorySnapshot {
  people: PersonRecord[];
  devices: DeviceRecord[];
}
export interface CatalogTool {
  id: number;
  providerId: number;
  name: string;
  provider: string;
}
export interface CatalogPerson {
  id: number;
  name: string;
  no: string;
}
export interface AssignmentPeriod {
  personId: number;
  name: string;
  no: string;
  startedAt: string | null;
  endedAt: string | null;
}
export interface HandoverPreview {
  custodyId: number;
  history: AssignmentPeriod[];
  logins: { provider: string; login: string; accountId: number | null; allowedPeople: number[] }[];
}
export interface HandoverInput {
  custodyId: number;
  personId: number;
  loginAction: "logout" | "keep";
  expectedLogins: Pick<HandoverPreview["logins"][number], "provider" | "login" | "accountId">[];
}
export interface HandoverResult {
  pending: number;
  logoutQueued: number;
  retained: number;
}
export interface MemberChange {
  expected: number[];
  members: number[];
  logoutRemoved: boolean;
}
export interface MemberChangeResult {
  pending: number;
  logoutQueued: number;
}
export interface PersonAccountHistory {
  login: string;
  provider: string;
  startedAt: string;
  endedAt: string;
}
export interface RegisteredAccount {
  memberIds: number[];
  memberNames: string[];
  membersManaged: boolean;
  id: number;
  login: string;
  provider: string;
  tool: string | null;
  toolId: number | null;
  method: string | null;
  mode: string | null;
  ownership: string;
  registrant: string | null;
  registrantId: number | null;
  subscription: number | null;
  subscriptionEntryId?: number | null;
  plan: string | null;
  price: string | null;
  currency: string | null;
  cycle: number | null;
  seats: number | null;
  funding: string | null;
  payer: string | null;
  payerId: number | null;
  purchased: string | null;
  expiry: string | null;
  autorenew: boolean | null;
  renewalStart?: string | null;
  hasScheduledSubscription?: boolean;
  disabledOn?: string | null;
}
export interface AccountActivityTarget {
  accountId: number;
  provider: string;
  login: string;
}
export type AccountActivityKind =
  "manual_login" | "manual_logout" | "password_pending" | "password_updated";
export interface AccountActivityInput {
  operation: string;
  kind: AccountActivityKind;
  occurredAt: string;
  performedBy?: number;
  deviceId?: number;
  surface?: "web" | "desktop" | "cli";
}
export interface AccountActivityEvent {
  key: string;
  at: string;
  kind: string;
  source: "admin" | "device" | "employee" | "ledger";
  person: string | null;
  device: string | null;
  tool: string | null;
  surface: string | null;
  label: string | null;
  fields: string[] | null;
}
export interface AccountActivityResult {
  events: AccountActivityEvent[];
  total: number;
  nextOffset: number;
  more: boolean;
  passwordState: "password_pending" | "password_updated" | "password_retained" | null;
  passwordAt: string | null;
}
export interface AccountCatalog {
  records: RegisteredAccount[];
  disabledRecords?: RegisteredAccount[];
  disabledReports?: InventoryRow[];
  tools: CatalogTool[];
  people: CatalogPerson[];
  subscriptions: {
    id: number;
    label: string;
    provider: string;
    seats: number;
  }[];
}
export interface AccountPurchase {
  plan: string;
  price: string;
  currency: string;
  funding: string;
  payer: number;
  cycle: number;
  seats: number;
  purchasedOn: string;
  autoRenew: boolean | null;
}
export interface SubscriptionInput {
  operation: string;
  tool: number;
  accountId: number;
  mode: string;
  purchase: AccountPurchase;
  accountShortcut?: boolean;
  posting?: PostingInput;
}
export interface SubscriptionRecord {
  id: number;
  label: string;
  provider: string;
  plan: string | null;
  mode: string | null;
  seats: number | null;
  price: string | null;
  currency: string | null;
  cycle: number | null;
  funding: string | null;
  payerId: number | null;
  payer?: string | null;
  purchased: string | null;
  expiry: string | null;
  autorenew: boolean | null;
  toolId: number | null;
  accounts: string[];
  previousAccounts: string[];
  scheduled?: boolean;
  entryId: number | null;
  locked: boolean;
}
export type RenewalStatus = "on" | "off" | "unknown";
export type TaskKind = "missing_subscription" | "expiry" | "idle" | "duplicate" | "offboard" | "cleanup" | "rotate" | "offboard_logout" | "onboard";
export interface OnboardingDefault {
  toolId: number;
  plan: string;
}
export interface OnboardingProduct extends Omit<OnboardingDefault, "plan"> {
  provider: string;
  product: string;
  plan: string | null;
  plans: string[];
}
export interface AccountDailyUsageRow {
  day: string;
  officialTokens?: string | null;
  officialUpdatedAt?: string | null;
  officialFinalized?: boolean;
  tokens: string | null;
  complete: boolean;
  updatedAt: string | null;
}
export type TaskResolution = "done" | "cancelled";
export interface SubscriptionTask {
  key: string;
  kind: TaskKind;
  subscriptionId: number | null;
  accountId: number | null;
  deviceId: number | null;
  device: string | null;
  personId: number | null;
  person: string | null;
  assignee: string | null;
  label: string;
  provider: string;
  expiry: string | null;
  relatedId: number | null;
  relatedLabel: string | null;
  reason: string | null;
  detectedPlan?: string | null;
  state: TaskResolution | null;
  note: string | null;
  closedAt: string | null;
}
export interface PostingInput {
  paidOn: string;
  reimbursedOn: string;
  note: string;
}
export interface WalletDeposit {
  operation: string;
  amount: string;
  currency: string;
  bookedOn: string;
  note: string;
}
export interface ExpenseAttribution {
  login: string | null;
  employee: string | null;
  name: string | null;
  sharedAccounts: boolean;
  sharedPeople: boolean;
}
export interface WalletEntry extends ExpenseAttribution {
  id: number;
  subscriptionId: number | null;
  chargeId: number | null;
  subscription: string | null;
  provider: string | null;
  plan: string | null;
  accounts: string[];
  tools?: string[];
  seatCapacity?: number | null;
  seats?: {
    number: number;
    accountId: number | null;
    login: string | null;
    people: { id: number; name: string; number: string }[];
  }[] | null;
  amount: string;
  currency: string;
  kind: "deposit" | "company" | "employee_reimbursed" | "employee_self";
  delta: string;
  bookedOn: string;
  note: string | null;
}
export interface WalletOverview {
  balances: { currency: string; balance: string; monthOut: string }[];
  entries: WalletEntry[];
}
export interface AccountInput {
  tool: number;
  login: string;
  method: string;
  ownership: string;
  mode: string;
  registeredBy: number;
  currentUser?: number;
  purchase: AccountPurchase | null;
  existingSubscription: number;
}
export interface AccountStatusTarget {
  id: number;
  provider: string;
  login: string;
}
export interface MetricGroup {
  sharedAccounts?: boolean;
  sharedPeople?: boolean;
  login: string | null;
  provider: string | null;
  tool?: string | null;
  employee: string | null;
  name: string | null;
}
export interface Overview {
  expiring: {
    id: number;
    label: string;
    provider: string;
    expiry: string;
    days: number;
    accounts: string[];
  }[];
  month: string;
  accounts: { login: string; provider: string }[];
  costs: (MetricGroup & {
    currency: string;
    amount: number | null;
    incomplete: boolean;
    seats?: WalletEntry["seats"];
  })[];
  usage: (MetricGroup & { tokens: string; deviceId: string })[];
  officialUsage?: { login: string; provider: string; tokens: string; throughDay: string }[];
}
export type TokenDimension = "person" | "device" | "account" | "provider" | "product";
export type TokenGrain = "day" | "week" | "month";
export type TokenFilters = Record<TokenDimension, string>;
export interface TokenUsageQuery extends TokenFilters {
  start: string;
  end: string;
  grain: TokenGrain;
  group: TokenDimension;
  bucket: string;
  sort: "date" | "tokens";
  page: number;
}
export interface TokenUsagePoint {
  key: string;
  start: string;
  end: string;
  tokens: string | null;
  status: "complete" | "partial" | "missing";
}
export interface TokenUsageReport {
  total: string;
  attributed: string;
  accounts: number;
  observedDays: number;
  trend: TokenUsagePoint[];
  ranking: { key: string; label: string; detail: string; tokens: string }[];
  rankings: Record<TokenDimension, TokenUsageReport["ranking"]>;
  details: {
    day: string;
    personId: string | null;
    person: string | null;
    employee: string | null;
    deviceId: string;
    device: string;
    login: string | null;
    providerId: string;
    provider: string;
    toolId: string;
    tool: string;
    tokens: string;
    covered: boolean;
    official?: boolean;
    remainder?: boolean;
  }[];
  detailCount: number;
  pageSize: number;
}
export interface LogFilters {
  period: string;
  actor: string;
  action: string;
  result: string;
  target: string;
}
export interface LogQuery extends LogFilters { page: number; snapshot?: number }
export interface LogReport {
  rows: { id: number; at: string; actor: string; action: string; target: string; status: number }[];
  total: number; page: number; pages: number; snapshot: number;
  actors: string[]; actions: string[];
}
export interface Bridge {
  setupAddress(): Promise<string | null>;
  setServerAddress(value: string): Promise<void>;
  launchMode: "chooser" | "demo" | "normal";
  openMode(mode: "formal" | "demo"): Promise<void>;
  exportData(): Promise<boolean>;
  exportCSV(): Promise<string | false>;
  personAccess(id: number, role: PersonAccessRole): Promise<{ key: string }>;
  personalLogin(key: string): Promise<PersonalAccounts>;
  personalLogout(): Promise<void>;
  personalAccounts(): Promise<PersonalAccounts | null>;
  employeeChoices(): Promise<EmployeeChoice[] | null>;
  employeeSignIn(no: string, password: string): Promise<EmployeeProfile>;
  employeeProfile(): Promise<EmployeeProfile | null>;
  employeeClaimDevice(): Promise<EmployeeProfile>;
  employeeLeave(): Promise<void>;
  employeeAccounts(): Promise<PersonalAccounts>;
  checklist(id: number): Promise<ChecklistItem[]>;
  prepareChecklist(id: number): Promise<void>;
  recordChecklist(
    id: number,
    work: number,
    state: ChecklistState,
    receiverId: number,
  ): Promise<void>;
  operationLog(query: LogQuery): Promise<LogReport>;
  overview(month?: string): Promise<Overview>;
  tokenUsage(query: TokenUsageQuery): Promise<TokenUsageReport>;
  tasks(): Promise<SubscriptionTask[]>;
  onboardingDefaults(): Promise<OnboardingProduct[]>;
  saveOnboardingDefaults(defaults: OnboardingDefault[]): Promise<{ ok: boolean }>;
  resolveTask(input: {
    key: string;
    state: TaskResolution;
    note: string;
    confirmedLogout?: boolean;
  }): Promise<{ ok: boolean }>;
  accountCatalog(): Promise<AccountCatalog>;
  accountMembers(id: number): Promise<AssignmentPeriod[]>;
  accountDailyUsage(id: number): Promise<AccountDailyUsageRow[]>;
  changeAccountMembers(id: number, input: MemberChange): Promise<MemberChangeResult>;
  personAccountHistory(id: number): Promise<PersonAccountHistory[]>;
  deviceLogouts(target: DeviceLogoutIdentity): Promise<DeviceLogoutStatus[]>;
  requestDeviceLogout(target: DeviceLogoutIdentity & { deviceId: number; operation: string }): Promise<{ id: string }>;
  createAccount(input: AccountInput): Promise<{ id: number }>;
  ensureObservedAccount(target: Pick<RegisteredAccount, "provider" | "login">): Promise<{ id: number }>;
  editAccount(
    id: number,
    input: AccountInput,
    currentSubscription: number,
  ): Promise<{ id: number }>;
  retireAccount(target: AccountStatusTarget): Promise<{ id: number }>;
  reactivateAccount(target: AccountStatusTarget): Promise<{ id: number }>;
  accountActivity(
    target: AccountActivityTarget,
    offset?: number,
    limit?: number,
  ): Promise<AccountActivityResult>;
  recordAccountActivity(
    id: number,
    input: AccountActivityInput,
  ): Promise<{ id: number }>;
  subscriptions(accountId?: number): Promise<SubscriptionRecord[]>;
  createSubscription(input: SubscriptionInput): Promise<{ id: number }>;
  editSubscription(
    id: number,
    input: SubscriptionInput,
  ): Promise<{ id: number }>;
  attachSubscription(id: number, accountId: number): Promise<{ id: number }>;
  postSubscription(id: number, input: PostingInput): Promise<{ id: number }>;
  recordRenewal(id: number, status: RenewalStatus): Promise<{ id: number }>;
  wallet(): Promise<WalletOverview>;
  depositWallet(input: WalletDeposit): Promise<{ id: number }>;
  state(): Promise<DeviceState>;
  startReporting(): Promise<void>;
  confirm(eventID: string): Promise<void>;
  logoutLocal(eventID: string): Promise<DeviceLogoutOutcome>;
  markLocalLogout(eventID: string): Promise<DeviceLogoutOutcome>;
  sync(): Promise<void>;
  startInAdmin: boolean;
  adminURL(): Promise<string>;
  scan(loginTool?: AccountProduct): Promise<void>;
  adminLogin(password: string): Promise<void>;
  adminLogout(): Promise<void>;
  inventory(): Promise<InventoryRow[]>;
  directory(): Promise<DirectorySnapshot>;
  savePerson(id: number, input: PersonInput): Promise<{ id: number }>;
  offboardPerson(id: number, left: string, logoutDevices: boolean): Promise<{
    id: number;
    pending?: number;
    logoutQueued?: number;
  }>;
  saveDevice(id: number, input: DeviceInput): Promise<{ id: number }>;
  deviceHandover(id: number): Promise<HandoverPreview>;
  transferDevice(id: number, input: HandoverInput): Promise<HandoverResult>;
  deactivateDevice(id: number): Promise<{ id: number }>;
}
