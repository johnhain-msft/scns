/**
 * Meta-dashboard — the operator's voice on a broker.
 *
 * A message needs a registered sender (`POST /api/messages` refuses an unknown
 * participant), so the dashboard holds one durable identity per broker:
 * {@link OPERATOR_SESSION_ID}. Registration is idempotent — re-registering a
 * known id revives the row — so "ensure then send" is safe to repeat, and a
 * participant the broker has since purged to history is simply re-created.
 *
 * The operator session is a real session row and shows up in `list_sessions`.
 * The aggregator flags it (`isOperator`) so the UI can draw it as "you" and
 * exclude it from the people-counts.
 */
import { BrokerHttpError, type BrokerClient, type RawMessage } from './broker-client.js'
import { OPERATOR_SESSION_ID } from './aggregator.js'

export const OPERATOR_PURPOSE = 'SCNS meta-dashboard operator console'

export interface OperatorSendInput {
  /** Direct recipient; null/undefined with no `teamId` means broadcast. */
  readonly receiverId?: string | null
  /** Post into a team's channel instead of the direct/broadcast lane. */
  readonly teamId?: string | null
  readonly content: string
  /** `working_dir` for the operator row — a child refuses foreign roots. */
  readonly workingDir?: string
}

export interface OperatorSendResult {
  readonly message: RawMessage
  readonly senderId: string
  readonly registered: boolean
}

export async function ensureOperatorSession(
  client: BrokerClient,
  workingDir?: string,
): Promise<void> {
  await client.registerSession({
    id: OPERATOR_SESSION_ID,
    purpose: OPERATOR_PURPOSE,
    ...(workingDir ? { workingDir } : {}),
  })
}

function isUnknownParticipant(err: unknown): boolean {
  return err instanceof BrokerHttpError && err.status === 404
}

/**
 * Send as the operator. Registers first (cheap, idempotent); if the broker
 * still reports an unknown participant — a purge raced the register — the
 * registration is repeated once before the error is surfaced.
 */
export async function sendOperatorMessage(
  client: BrokerClient,
  input: OperatorSendInput,
): Promise<OperatorSendResult> {
  const content = input.content.trim()
  if (content === '') throw new Error('content is required')
  await ensureOperatorSession(client, input.workingDir)

  const attempt = (): Promise<RawMessage> =>
    input.teamId
      ? client.sendTeamMessage(input.teamId, {
          senderId: OPERATOR_SESSION_ID,
          content,
          toAgentId: input.receiverId ?? null,
        })
      : client.sendMessage({
          senderId: OPERATOR_SESSION_ID,
          receiverId: input.receiverId ?? null,
          content,
        })

  try {
    const message = await attempt()
    return { message, senderId: OPERATOR_SESSION_ID, registered: true }
  } catch (err) {
    if (!isUnknownParticipant(err)) throw err
    await ensureOperatorSession(client, input.workingDir)
    const message = await attempt()
    return { message, senderId: OPERATOR_SESSION_ID, registered: true }
  }
}
