# Email OTP delivery receipts

The login mailer generates a new random 128-bit hex receipt per actual SMTP send. It places only that value in the Mailgun-supported `X-Mailgun-Variables` JSON as `ddc_otp_receipt`. Mail metadata can be visible to the recipient. Never put a mailbox or a mailbox hash, user ID, browser flow, code, credential or authentication material in it. The receipt does not grant or alter access. Email binding does not attach it.

The backend writes `email_otp_receipt` with stage `smtp_accepted` only after successful SMTP DATA acknowledgment and an accepted recipient. A no-send 200, SMTP rejection or rate-limit logs no acceptance. `smtpAttemptMs` can include failures, while `smtpAcceptMs` is present only on an acknowledged send. A successful normal verify reads the receipt of the server-side challenge it consumed and emits `otp_verified` for that receipt; invalid codes and the review path have no such event. The events reuse the existing separate private request ID and validated browser-flow diagnostics, and the public API is unchanged. These fields are diagnostics only, not authorization.

## Provider receipt handoff (no new endpoint)

For an approved analysis request, the domain operations owner reads the provider's Events/Logs for the approved environment and time window, scoped to OTP receipt metadata. The read-only provider adapter may project only these fields for downstream offline aggregation:

| Field | Format |
| --- | --- |
| `receipt` | Exactly 32 lower-case hex characters from provider event `user-variables.ddc_otp_receipt` |
| `stage` | `provider_delivered` for receiving-server acceptance, `provider_deferred` for temporary failure, `provider_failed` for permanent failure |
| `atMs` | Provider event epoch timestamp in milliseconds |

Discard unknown stages, missing/invalid receipt values, contact data, payloads and unrelated mail. Do not import opens or clicks. Match only an exact receipt on an actual `smtp_accepted` row, deduplicate duplicate stages per receipt, and report unpaired rows separately. An OTP verify may not have a paired provider record. Receiving-server acceptance is not evidence of inbox delivery or a user reading the message. Source and target time windows, data lag and unsynchronized clocks must be explicit in timing reports. Do not join historical receipt-less events by timestamp, contact or a guessed order.

## Before operational use

The loopback SMTP test exercises the real HTTP handlers, actual Nodemailer SMTP provider transport and a synthetic repository. It does not use Mailgun. In authorized TEST, prove that the provider retains the variable from the MIME header on the correct OTP event, including a negative/deferral path if a safe fixture exists, and confirm the read-only domain scope and diagnostic retention. Normal production rollout and any OTP-store handoff must be verified separately; this candidate changes neither ingress nor challenge-store semantics.
