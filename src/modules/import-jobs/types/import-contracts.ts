export type ImportJobStatus = 'OK' | 'PARTIAL' | 'FAILURE' | 'SKIPPED_LOCKED'
export type ImportErrorCode = 'REAUTH_REQUIRED'
export type StatementImportRunState = ImportJobStatus | 'RUNNING'
export type TxnImportRunState = ImportJobStatus | 'RUNNING'

export type ImportWindowSource = 'watermark' | 'firestore_max_txn' | 'none'
export type ImportFailureStatus = 'OPEN' | 'RETRYING' | 'RESOLVED' | 'IGNORED'
export type ImportFailureType = 'PARSE_MISS' | 'PARSE_ERROR' | 'CARD_RULE_MISMATCH' | 'WRITE_FAILED' | 'CARD_NOT_FOUND'

export type BankParserName = 'parseSbiTxn' | 'parseHdfcTxn' | 'parseIciciTxn'

export interface BankConfig {
  bankKey: string
  account: string
  cardLast4?: string
  knownCards?: string[]
  labelName: string
  parserName?: BankParserName
  senderAllowlist?: string[]
  fallbackStartDate: string
}

export interface ImportWindow {
  startDate: string | null
  source: ImportWindowSource
  watermarkCutoffMs: number | null
}

export interface ParsedBankTransaction {
  txnDate: string
  txnTimestamp: string
  account: string
  cardLast4: string
  amount: number
  merchant: string
  channel: string
  referenceNo?: string
  bankKey: string
  emailId: string
  importedAt: string
}

export interface PersistableTransaction {
  txnDate: Date
  txnTimestamp: Date | null
  cardKey: string
  amount: number
  merchant: string
  channel: string
  bankKey: string
  emailId: string
  dedupeKey: string
  importedAt: Date
  referenceNo: string | null
  externalId: string | null
  emailSubject: string | null
  emailBody: string | null
}

export interface BankImportStats {
  messages: number
  messagesFromSearch: number
  inserted: number
  duplicates: number
  skipped: number
  parseMiss: number
  parseErrors: number
  writeFailures?: number
  cardMissing?: number
}

export interface BankImportResult {
  bankKey: string
  summary: string
  stats: BankImportStats
  error?: string
  errorCode?: ImportErrorCode
}

export interface ImportRunSummary {
  job: 'cc_txn_import'
  status: ImportJobStatus
  errorCode?: ImportErrorCode
  reauthRequired?: boolean
  startedAt: string
  completedAt: string
  elapsedMs: number
  failureCount: number
  aggregate: BankImportStats
  spendCapAlertSent: boolean
  spendCap?: number
  spendThreshold?: number
  combinedCycleSpend?: number
  banks: BankImportResult[]
}

export interface CcTxnImportStatus {
  reauthRequired: boolean
  reason: 'credentials_missing' | 'last_run_reauth_required' | 'none'
  hasCredential: boolean
  credentialUpdatedAt: string | null
  credentialEmail: string | null
  lastRunAt: string | null
  /** In-flight runs are excluded, so this is always a settled status. */
  lastRunStatus: ImportJobStatus | null
  lastRunErrorCode: ImportErrorCode | null
}

export interface CcTxnImportStartResult {
  jobRunId: string
  status: 'RUNNING'
  startedAt: string
}

export interface CcTxnImportRunSnapshot {
  jobRunId: string
  status: TxnImportRunState
  startedAt: string
  completedAt: string | null
  payload: ImportRunSummary | CcTxnImportStartResult
}

export interface PolledMessage {
  id: string
  receivedAtMs: number
  from: string
  subject: string
  body: string
}

export interface ImportFailureRecord {
  id: string
  jobKey: string
  bankKey: string
  messageId: string
  receivedAtMs: number | null
  fromAddress: string | null
  subject: string | null
  bodyPreview: string | null
  failureType: ImportFailureType
  failureReason: string
  errorText: string | null
  status: ImportFailureStatus
  attemptCount: number
  firstSeenAt: string
  lastSeenAt: string
  lastRetriedAt: string | null
  resolvedAt: string | null
  resolvedTxnId: string | null
  createdAt: string
  updatedAt: string
}

export interface ImportFailureListResult {
  items: ImportFailureRecord[]
  total: number
  page: number
  pageSize: number
}

export interface ImportFailureRetryResult {
  selected: number
  attempted: number
  resolved: number
  stillOpen: number
  notFoundInGmail: number
  bankBreakdown: Record<string, { attempted: number; resolved: number; stillOpen: number; notFoundInGmail: number }>
}

export interface ImportFailureIgnoreResult {
  selected: number
  ignored: number
}

export interface WatermarkRebaseResult {
  dryRun: boolean
  days: number
  rebasedAtIso: string
  banks: Array<{
    bankKey: string
    watermarkIso: string
    watermarkCutoffMs: number
    updated: boolean
  }>
}

export type StatementParseFlow = 'direct' | 'cloudPdf'

export interface StatementImportSourceConfig {
  cardKey: string
  labelName: string
  flow: StatementParseFlow
}

export interface StatementImportResult {
  cardKey: string
  labelName: string
  flow: StatementParseFlow
  inserted: number
  updated: number
  skipped: number
  failed: number
  summary: string
  statementId?: string
  statementMonth?: string
  /** Most recent stored statement for the card (any month), attached after the run. */
  latestStatement?: {
    statementMonth: string
    totalAmountDue: number
    minimumAmountDue: number
    dueDate: string
  } | null
  errorCode?: ImportErrorCode
  error?: string
}

export interface StatementImportRunSummary {
  job: 'cc_statements_import'
  status: ImportJobStatus
  errorCode?: ImportErrorCode
  reauthRequired?: boolean
  startedAt: string
  completedAt: string
  elapsedMs: number
  runMonth: string
  failureCount: number
  aggregate: {
    inserted: number
    updated: number
    skipped: number
    failed: number
  }
  cards: StatementImportResult[]
}

export interface CcStatementsImportStartResult {
  jobRunId: string
  status: 'RUNNING'
  startedAt: string
}

export interface CcStatementsImportRunSnapshot {
  jobRunId: string
  status: StatementImportRunState
  startedAt: string
  completedAt: string | null
  payload: StatementImportRunSummary | CcStatementsImportStartResult
}

export interface CcStatementsImportStatus {
  reauthRequired: boolean
  reason: 'credentials_missing' | 'last_run_reauth_required' | 'none'
  hasCredential: boolean
  credentialUpdatedAt: string | null
  credentialEmail: string | null
  lastRunAt: string | null
  lastRunStatus: StatementImportRunState | null
  lastRunErrorCode: ImportErrorCode | null
}
