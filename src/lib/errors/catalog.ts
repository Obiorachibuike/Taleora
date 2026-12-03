/**
 * Error catalog — the single source of truth for every error code Taleora can return.
 *
 * Each entry defines the HTTP status, category, default user-facing message and the
 * suggested corrective action. Callers may override the message (for example to name
 * the exact environment variable or database table involved) but the status and
 * category always come from here, so classification is never ad-hoc.
 *
 * Rules for messages:
 *   - say what failed and, when known, why;
 *   - say what the user can do next;
 *   - never include credentials, connection strings, secrets or stack traces.
 */
import type { CatalogEntry, ErrorCategory, LogLevel } from "./types";

function entry(
  status: number,
  category: ErrorCategory,
  message: string,
  action?: string,
  extra?: { retryable?: boolean; logLevel?: LogLevel }
): CatalogEntry {
  return { status, category, message, action, ...extra };
}

export const ERROR_CATALOG = {
  // ─── Request / validation ────────────────────────────────────────────────
  INVALID_REQUEST: entry(400, "validation", "The request could not be processed because it is malformed.", "Check the request and try again."),
  INVALID_JSON: entry(400, "validation", "The request body is not valid JSON.", "Send a valid JSON body with Content-Type: application/json."),
  REQUEST_BODY_MISSING: entry(400, "validation", "The request body is missing.", "Send the required JSON body with this request."),
  MISSING_REQUIRED_FIELD: entry(400, "validation", "One or more required fields are missing.", "Fill in all required fields and try again.", { logLevel: "warn" }),
  INVALID_PATH_PARAMETER: entry(400, "validation", "A value in the request URL is not a valid identifier.", "Check the link, or open the item from its list.", { logLevel: "warn" }),
  INVALID_QUERY_PARAMETER: entry(400, "validation", "A query parameter has an invalid value.", "Correct the query parameter and try again.", { logLevel: "warn" }),
  VALIDATION_FAILED: entry(422, "validation", "One or more fields contain invalid values.", "Correct the highlighted fields and try again.", { logLevel: "warn" }),
  PAYLOAD_TOO_LARGE: entry(413, "validation", "The request payload is larger than the allowed limit.", "Reduce the size of the payload and try again."),
  METHOD_NOT_ALLOWED: entry(405, "validation", "This endpoint does not support the HTTP method used.", "Use one of the supported methods for this endpoint."),
  UNSUPPORTED_MEDIA_TYPE: entry(415, "validation", "The request uses a content type this endpoint does not accept.", "Send the request with a supported content type."),

  // ─── Authentication ──────────────────────────────────────────────────────
  UNAUTHENTICATED: entry(401, "authentication", "You are not signed in, or your session has expired.", "Sign in and try again.", { logLevel: "warn" }),
  SESSION_INVALID: entry(401, "authentication", "Your session is no longer valid. It may have been revoked or replaced by a newer sign-in.", "Sign in again to continue.", { logLevel: "warn" }),
  SESSION_EXPIRED: entry(401, "authentication", "Your session has expired.", "Sign in again to continue.", { logLevel: "warn" }),
  FORBIDDEN: entry(403, "authorization", "You do not have permission to perform this action.", "Sign in with an account that has access, or contact an administrator.", { logLevel: "warn" }),
  ADMIN_REQUIRED: entry(403, "authorization", "Administrator access is required for this action.", "Sign in with an administrator account.", { logLevel: "warn" }),
  SUPER_ADMIN_REQUIRED: entry(403, "authorization", "Super-administrator access is required for this action.", "Sign in with a super-administrator account.", { logLevel: "warn" }),
  RESOURCE_OWNERSHIP_REQUIRED: entry(403, "authorization", "You do not have access to this resource because it belongs to another account.", "Open a resource that belongs to your account.", { logLevel: "warn" }),
  CSRF_ORIGIN_UNTRUSTED: entry(403, "authorization", "This request was blocked because it came from an untrusted origin (CSRF protection).", "Reload the app and retry from the Taleora website. If you are calling the API directly, send a matching Origin or Referer header.", { logLevel: "warn" }),

  AUTH_EMAIL_INVALID: entry(422, "validation", "The email address is not valid.", "Enter a valid email address such as name@example.com.", { logLevel: "warn" }),
  AUTH_NAME_INVALID: entry(422, "validation", "The name is missing or too long.", "Enter a name between 1 and 120 characters.", { logLevel: "warn" }),
  AUTH_PASSWORD_WEAK: entry(422, "validation", "The password does not meet the security requirements.", "Use at least 8 characters that include both letters and numbers.", { logLevel: "warn" }),
  AUTH_EMAIL_ALREADY_REGISTERED: entry(409, "conflict", "An account with this email address already exists. Sign in instead or use another email address.", "Sign in with this email address, or register with a different one.", { logLevel: "warn" }),
  AUTH_INVALID_CREDENTIALS: entry(401, "authentication", "The email address or password is incorrect. Check your details and try again.", "Check the email address and password, or reset your password if you have forgotten it.", { logLevel: "warn" }),
  AUTH_ACCOUNT_NOT_FOUND: entry(401, "authentication", "No account exists for the email address provided.", "Create an account, or check the email address and try again.", { logLevel: "warn" }),
  AUTH_ACCOUNT_SUSPENDED: entry(403, "authentication", "This account has been suspended and cannot sign in.", "Contact support to restore access to your account.", { logLevel: "warn" }),
  AUTH_ACCOUNT_DELETED: entry(403, "authentication", "This account has been deleted and can no longer be used.", "Create a new account if you want to continue using Taleora.", { logLevel: "warn" }),
  AUTH_PASSWORD_HASH_FAILED: entry(500, "internal", "Taleora could not securely hash the password, so the account was not created or updated.", "Try again. If the problem persists, share the reference ID with support."),
  AUTH_PASSWORD_VERIFICATION_FAILED: entry(500, "internal", "Taleora could not verify the password because the stored password hash is invalid or corrupted.", "Use 'Forgot password' to set a new password, and share the reference ID with support if the problem persists."),
  AUTH_USER_INSERT_FAILED: entry(500, "database", "The account could not be saved to the database, so registration was not completed.", "Try again. If the problem persists, share the reference ID with support."),
  AUTH_SESSION_CREATE_FAILED: entry(500, "database", "Your credentials were verified, but Taleora could not create your session. Please try again.", "Try signing in again. If the problem persists, share the reference ID with support."),
  AUTH_SECRET_MISSING: entry(503, "configuration", "Authentication is temporarily unavailable because the AUTH_SECRET environment variable is missing or invalid. Contact the administrator.", "Add a random AUTH_SECRET of at least 32 characters to the deployment environment and restart the application."),
  AUTH_SECRET_INVALID: entry(503, "configuration", "Authentication is temporarily unavailable because the AUTH_SECRET environment variable is too short or uses a placeholder value. Contact the administrator.", "Replace AUTH_SECRET with a random value of at least 32 characters and restart the application."),
  AUTH_RATE_LIMITED: entry(429, "rate_limit", "Too many attempts were made in a short period, so this request was blocked.", "Wait a few minutes before trying again.", { retryable: true, logLevel: "warn" }),
  AUTH_CURRENT_PASSWORD_INCORRECT: entry(401, "authentication", "The current password is incorrect, so the password was not changed.", "Enter the password you currently use for this account.", { logLevel: "warn" }),
  AUTH_PASSWORD_CHANGE_UNAVAILABLE: entry(400, "authentication", "This account does not have a password set, so it cannot be changed here.", "Sign in with the provider you used to create the account.", { logLevel: "warn" }),
  AUTH_PASSWORD_REQUIRED: entry(401, "authentication", "The password is incorrect, so the account was not deleted.", "Enter the password for this account to confirm deletion.", { logLevel: "warn" }),
  AUTH_TOKEN_INVALID: entry(400, "authentication", "This link is invalid or has already been used.", "Request a new link and use the most recent one.", { logLevel: "warn" }),
  AUTH_TOKEN_EXPIRED: entry(400, "authentication", "This link has expired.", "Request a new link and use it before it expires.", { logLevel: "warn" }),
  AUTH_TOKEN_MISSING: entry(400, "authentication", "The link is missing its security token.", "Open the full link from the email, or request a new one.", { logLevel: "warn" }),
  AUTH_SESSION_NOT_FOUND: entry(404, "not_found", "That session no longer exists.", "Refresh the list of active sessions.", { logLevel: "warn" }),

  // ─── Resources ───────────────────────────────────────────────────────────
  RESOURCE_NOT_FOUND: entry(404, "not_found", "The requested resource does not exist.", "Check the link or return to the dashboard.", { logLevel: "warn" }),
  PROJECT_NOT_FOUND: entry(404, "not_found", "This project does not exist, or it has been deleted.", "Return to your stories and open an existing project.", { logLevel: "warn" }),
  CHAPTER_NOT_FOUND: entry(404, "not_found", "This chapter does not exist, or it has been deleted.", "Return to the project and open an existing chapter.", { logLevel: "warn" }),
  CHAPTER_VERSION_NOT_FOUND: entry(404, "not_found", "That saved version of the chapter does not exist.", "Refresh the version history and choose an existing version.", { logLevel: "warn" }),
  CHARACTER_NOT_FOUND: entry(404, "not_found", "This character does not exist, or it has been deleted.", "Return to the character list and choose an existing character.", { logLevel: "warn" }),
  OUTLINE_NOT_FOUND: entry(404, "not_found", "This project does not have an outline yet.", "Generate an outline first, then try again.", { logLevel: "warn" }),
  STORY_NOT_FOUND: entry(404, "not_found", "This story does not exist, or it is not published.", "Check the link or publish the story first.", { logLevel: "warn" }),
  USER_NOT_FOUND: entry(404, "not_found", "The requested user does not exist.", "Refresh the user list and choose an existing user.", { logLevel: "warn" }),
  PLAN_NOT_FOUND: entry(404, "not_found", "The requested plan does not exist.", "Refresh the plans list and choose an existing plan.", { logLevel: "warn" }),
  FREE_PLAN_MISSING: entry(503, "configuration", "The default 'free' plan is missing from the database, so the account could not be given a plan.", "Run the database seed (npm run seed) to create the default plans."),
  AI_PROVIDER_NOT_FOUND: entry(404, "not_found", "The AI provider does not exist.", "Open Admin → AI Providers and choose an existing provider.", { logLevel: "warn" }),
  AI_MODEL_NOT_FOUND: entry(404, "not_found", "The AI model does not exist.", "Open Admin → AI Models and choose an existing model.", { logLevel: "warn" }),
  AI_ASSIGNMENT_NOT_FOUND: entry(404, "not_found", "The AI task assignment does not exist.", "Open Admin → AI Assignments and choose an existing assignment.", { logLevel: "warn" }),
  FEATURE_FLAG_NOT_FOUND: entry(404, "not_found", "The feature flag does not exist.", "Refresh the feature flags list.", { logLevel: "warn" }),
  FEATURE_FLAG_ALREADY_EXISTS: entry(409, "conflict", "A feature flag with this key already exists.", "Edit the existing feature flag instead of creating a new one.", { logLevel: "warn" }),
  PUBLICATION_NOT_FOUND: entry(404, "not_found", "This story is not currently published, so there is nothing to change.", "Publish the story first, then try again.", { logLevel: "warn" }),
  SELF_CHANGE_FORBIDDEN: entry(403, "authorization", "You cannot make this change to your own account.", "Ask another administrator to make this change.", { logLevel: "warn" }),
  AI_ASSIGNMENT_EXISTS: entry(409, "conflict", "An AI model is already assigned to this task.", "Edit the existing assignment instead of creating a new one.", { logLevel: "warn" }),
  AI_PROVIDER_NAME_TAKEN: entry(409, "conflict", "An AI provider with this name already exists.", "Choose a different provider name, or edit the existing provider.", { logLevel: "warn" }),
  AI_MODEL_ALREADY_EXISTS: entry(409, "conflict", "This model identifier is already registered for the selected provider.", "Edit the existing model, or choose a different model identifier.", { logLevel: "warn" }),
  AI_MODEL_IN_USE: entry(409, "conflict", "This model is assigned to one or more AI tasks, so it cannot be deleted.", "Remove the model from every task assignment first, then delete it.", { logLevel: "warn" }),
  EXPORT_JOB_NOT_FOUND: entry(404, "not_found", "This export does not exist.", "Start a new export from the project page.", { logLevel: "warn" }),
  EXPORT_FILE_NOT_FOUND: entry(404, "not_found", "The exported file is no longer available on the server.", "Generate the export again.", { logLevel: "warn" }),
  CONFLICT: entry(409, "conflict", "This change conflicts with the current state of the resource.", "Refresh the page to load the latest version, then try again.", { logLevel: "warn" }),
  VERSION_CONFLICT: entry(409, "conflict", "This item was changed in another tab or by another request, so your change was not saved.", "Reload the latest version, re-apply your changes and save again.", { logLevel: "warn" }),
  RATE_LIMITED: entry(429, "rate_limit", "Too many requests were made in a short period, so this request was blocked.", "Wait a moment before trying again.", { retryable: true, logLevel: "warn" }),

  // ─── Entitlements & payments ─────────────────────────────────────────────
  INSUFFICIENT_CREDITS: entry(402, "entitlement", "You do not have enough generation credits for this action.", "Upgrade your plan or wait for your credits to renew, then try again.", { logLevel: "warn" }),
  PLAN_LIMIT_REACHED: entry(403, "entitlement", "You have reached the limit included in your current plan.", "Upgrade your plan to create more, or remove an existing item.", { logLevel: "warn" }),
  EXPORT_NOT_ALLOWED: entry(403, "entitlement", "Your current plan does not include manuscript exports.", "Upgrade to a plan that includes exports.", { logLevel: "warn" }),
  SUBSCRIPTION_NOT_FOUND: entry(404, "not_found", "No active subscription was found for this account.", "Choose a plan on the billing page.", { logLevel: "warn" }),
  SUBSCRIPTION_NOT_CANCELLABLE: entry(409, "conflict", "This subscription cannot be cancelled because it is not active.", "Refresh the billing page to see the current subscription status.", { logLevel: "warn" }),
  PAYMENT_PROVIDER_NOT_CONFIGURED: entry(503, "configuration", "Payments are unavailable because the payment provider credentials are not configured.", "Add the payment provider keys to the deployment environment and restart the application."),
  PAYMENT_VERIFICATION_FAILED: entry(502, "payment", "The payment provider could not verify this transaction.", "Wait a moment and try again, or contact support with the payment reference.", { retryable: true }),
  PAYMENT_WEBHOOK_SIGNATURE_INVALID: entry(401, "payment", "The webhook signature is invalid, so the event was rejected.", "Configure the webhook secret that matches the provider dashboard.", { logLevel: "warn" }),
  PAYMENT_REFERENCE_REQUIRED: entry(400, "validation", "The payment reference is missing.", "Provide the payment reference returned by the payment provider.", { logLevel: "warn" }),

  // ─── Database ────────────────────────────────────────────────────────────
  DB_URL_MISSING: entry(503, "configuration", "Taleora is not connected to a database because DATABASE_URL is not configured.", "Add DATABASE_URL (a PostgreSQL connection string) to the deployment environment and restart the application."),
  DB_URL_INVALID: entry(503, "configuration", "DATABASE_URL is not a valid PostgreSQL connection string.", "Set DATABASE_URL to a value such as postgres://user:password@host:5432/database and restart the application."),
  DB_CONNECTION_FAILED: entry(503, "database", "Taleora could not establish a PostgreSQL connection. Verify DATABASE_URL, database availability, network access and connection permissions.", "Check that the PostgreSQL server is running and reachable from this deployment, then try again.", { retryable: true }),
  DB_CONNECTION_TIMEOUT: entry(504, "database", "Taleora timed out while connecting to PostgreSQL.", "Check network access to the database and the server's connection settings, then try again.", { retryable: true }),
  DB_AUTH_FAILED: entry(503, "database", "PostgreSQL rejected the supplied database credentials. Verify the username and password in DATABASE_URL.", "Correct the username and password in DATABASE_URL and restart the application."),
  DB_POOL_EXHAUSTED: entry(503, "database", "The PostgreSQL connection pool is exhausted — too many connections are in use.", "Wait a few seconds and try again. If this happens often, raise the pool limit or the database's max_connections.", { retryable: true }),
  DB_NOT_FOUND: entry(503, "database", "The database named in DATABASE_URL does not exist on the PostgreSQL server.", "Create the database or correct the database name in DATABASE_URL, then restart the application."),
  DB_TABLE_MISSING: entry(503, "database", "Taleora cannot access a required table because it does not exist in the configured database. Verify that the correct database is selected and all migrations have been applied.", "Run the database migrations (npm run db:migrate) against the database in DATABASE_URL, then try again."),
  DB_COLUMN_MISSING: entry(503, "database", "The database schema does not match the application: a column the application expects is missing.", "Apply the pending database migrations (npm run db:migrate), then try again."),
  DB_MIGRATION_PENDING: entry(503, "database", "The database schema is outdated. Apply the pending database migrations before retrying this operation.", "Run npm run db:migrate against the database in DATABASE_URL, then try again."),
  DB_MIGRATION_FAILED: entry(500, "database", "The database migrations could not be applied.", "Inspect the migration error in the server logs, fix the migration or database state, and run the migrations again."),
  DB_DUPLICATE_KEY: entry(409, "conflict", "A record with the same unique value already exists, so this operation was not saved.", "Refresh the page and use a different value, or open the existing record.", { logLevel: "warn" }),
  DB_FOREIGN_KEY_VIOLATION: entry(409, "conflict", "This operation references a record that does not exist, or that is still in use by another record.", "Refresh the page and select an existing item, or remove the dependent records first.", { logLevel: "warn" }),
  DB_NOT_NULL_VIOLATION: entry(422, "validation", "A required value was missing, so the record could not be saved.", "Provide all required values and try again."),
  DB_CHECK_VIOLATION: entry(422, "validation", "A value did not satisfy a database constraint, so the record was not saved.", "Check the values you entered and try again."),
  DB_INVALID_QUERY: entry(500, "database", "Taleora could not run a database query because the query is invalid.", "This is a server-side defect. Share the reference ID with support."),
  DB_QUERY_FAILED: entry(500, "database", "A database query failed, so the operation could not be completed.", "Try again. If the problem persists, share the reference ID with support."),
  DB_TRANSACTION_FAILED: entry(409, "conflict", "The database transaction could not be completed because of a concurrent update or lock conflict.", "Try the operation again.", { retryable: true, logLevel: "warn" }),
  DB_PERMISSION_DENIED: entry(503, "database", "The database user does not have permission to perform this operation.", "Grant the required privileges to the database role used in DATABASE_URL, then try again."),
  DB_ERROR: entry(500, "database", "A database error prevented this operation from completing.", "Try again. If the problem persists, share the reference ID with support."),

  // ─── Configuration / environment ─────────────────────────────────────────
  ENV_MISSING: entry(503, "configuration", "This feature is unavailable because a required environment variable is not configured.", "Add the missing environment variable to the deployment environment and restart the application."),
  ENV_INVALID: entry(503, "configuration", "This feature is unavailable because an environment variable has an invalid value.", "Correct the environment variable in the deployment environment and restart the application."),
  ENCRYPTION_KEY_MISSING: entry(503, "configuration", "AI provider credentials cannot be stored or read because AI_CONFIG_ENCRYPTION_KEY is not configured.", "Set AI_CONFIG_ENCRYPTION_KEY to a random 32-byte key (64 hex characters or base64) and restart the application. Existing encrypted provider keys will need to be re-entered."),
  ENCRYPTION_KEY_INVALID: entry(503, "configuration", "AI provider credentials cannot be read because AI_CONFIG_ENCRYPTION_KEY is invalid or does not match the key used to encrypt them.", "Restore the AI_CONFIG_ENCRYPTION_KEY that was used when the provider keys were saved, or re-enter the provider keys after changing it."),

  // ─── AI providers ────────────────────────────────────────────────────────
  AI_NOT_CONFIGURED: entry(503, "configuration", "AI generation is unavailable because no AI model is assigned to this task.", "An administrator must assign a model to this task in Admin → AI Assignments."),
  AI_PROVIDER_DISABLED: entry(503, "configuration", "AI generation is unavailable because the configured AI provider is disabled.", "An administrator must enable the provider in Admin → AI Providers."),
  AI_MODEL_DISABLED: entry(503, "configuration", "AI generation is unavailable because the configured AI model is disabled.", "An administrator must enable the model in Admin → AI Models."),
  AI_TASK_UNSUPPORTED: entry(503, "configuration", "The configured AI model does not support this kind of generation.", "An administrator must assign a model that supports this task in Admin → AI Assignments."),
  AI_KEY_MISSING: entry(503, "configuration", "Story generation is unavailable because the configured AI provider API key is missing.", "An administrator must add the API key for the provider in Admin → AI Providers."),
  AI_KEY_INVALID: entry(502, "ai_provider", "The AI provider rejected the configured API key.", "An administrator must replace the API key for the provider in Admin → AI Providers."),
  AI_INSUFFICIENT_CREDITS: entry(402, "ai_provider", "The AI provider rejected this request because the account has insufficient credits. Check your provider billing balance.", "Add credit to the AI provider account, then try again."),
  AI_RATE_LIMITED: entry(429, "ai_provider", "The AI provider is temporarily rate-limiting requests. Please wait before generating another story.", "Wait a minute and try again.", { retryable: true, logLevel: "warn" }),
  AI_PROVIDER_UNAVAILABLE: entry(502, "ai_provider", "The AI provider is unavailable or could not be reached, so no content was generated.", "Wait a moment and try again. If the problem persists, check the provider's status page.", { retryable: true }),
  AI_PROVIDER_TIMEOUT: entry(504, "ai_provider", "Story generation exceeded the allowed processing time. Your generation status has been recorded where possible. Check your generation history before retrying.", "Check your generation history before starting a new generation.", { retryable: true }),
  AI_MODEL_UNAVAILABLE: entry(502, "ai_provider", "The configured AI model is unavailable or unsupported. Verify the model identifier in your AI configuration.", "An administrator must correct the model identifier in Admin → AI Models."),
  AI_CONTEXT_WINDOW_EXCEEDED: entry(422, "ai_provider", "The request is too long for the configured AI model's context window.", "Shorten the text or select a model with a larger context window, then try again.", { logLevel: "warn" }),
  AI_PROMPT_REJECTED: entry(422, "ai_provider", "The AI provider rejected the request as invalid.", "Review the request and try again. If the problem persists, check the model configuration.", { logLevel: "warn" }),
  AI_CONTENT_FILTERED: entry(422, "ai_provider", "The AI provider blocked this request because of its content policy, so no content was generated.", "Revise the text or prompt and try again.", { logLevel: "warn" }),
  AI_EMPTY_RESPONSE: entry(502, "ai_provider", "The AI provider returned an empty response, so no content was generated.", "Try again. If this keeps happening, verify the model and provider configuration."),
  AI_MALFORMED_RESPONSE: entry(502, "ai_provider", "The AI provider returned a response that could not be parsed.", "Try again. If this keeps happening, verify that the model supports structured output."),
  AI_STREAM_INTERRUPTED: entry(502, "ai_provider", "The AI response stream was interrupted before generation finished.", "Try again. Any text already received is shown above.", { retryable: true }),
  AI_TOKEN_GENERATION_FAILED: entry(502, "ai_provider", "The AI model stopped generating before producing any usable content.", "Try again with a shorter input or a different model."),
  AI_IMAGE_GENERATION_FAILED: entry(502, "ai_provider", "The AI provider did not return a usable image.", "Try again. If this keeps happening, verify that the model supports image generation."),
  AI_IMAGE_NOT_SUPPORTED: entry(503, "configuration", "The configured AI model does not support image generation.", "An administrator must assign an image-capable model to the IMAGE_GENERATION task."),
  AI_STREAMING_NOT_SUPPORTED: entry(503, "configuration", "The configured AI model does not support streaming responses.", "An administrator must assign a streaming-capable model to this task."),
  AI_ALL_MODELS_FAILED: entry(503, "ai_provider", "Every AI model configured for this task failed, so no content was generated.", "Review the failure reasons and the provider configuration, then try again.", { retryable: true }),
  AI_PROVIDER_ERROR: entry(502, "ai_provider", "The AI provider returned an error, so no content was generated.", "Try again. If the problem persists, check the provider's status page.", { retryable: true }),

  // ─── Background jobs ─────────────────────────────────────────────────────
  JOB_NOT_FOUND: entry(404, "not_found", "This generation job does not exist, or it belongs to another account.", "Check your generation history and open an existing job.", { logLevel: "warn" }),
  JOB_SUBMIT_FAILED: entry(500, "job", "The generation job could not be queued, so nothing was started.", "Try again. If the problem persists, share the reference ID with support."),
  JOB_DUPLICATE: entry(409, "conflict", "This generation is already queued or running, so a duplicate was not started.", "Wait for the existing job to finish, or cancel it before starting a new one.", { logLevel: "warn" }),
  JOB_ALREADY_COMPLETED: entry(409, "conflict", "This generation has already completed, so it cannot be changed.", "Start a new generation if you want different content.", { logLevel: "warn" }),
  JOB_ALREADY_FAILED: entry(409, "conflict", "This generation has already failed and cannot be changed.", "Start a new generation to try again.", { logLevel: "warn" }),
  JOB_ALREADY_CANCELLED: entry(409, "conflict", "This generation was already cancelled.", "Start a new generation if you still need it.", { logLevel: "warn" }),
  JOB_CANCELLED: entry(409, "conflict", "This generation was cancelled before it finished.", "Start a new generation if you still need it.", { logLevel: "warn" }),
  JOB_PERMANENTLY_FAILED: entry(500, "job", "This generation failed and will not be retried automatically.", "Review the failure reason, then start a new generation."),
  JOB_TIMEOUT: entry(504, "job", "This generation exceeded the maximum processing time and was stopped.", "Try again with a shorter request. Check your generation history first in case content was already saved.", { retryable: true }),
  JOB_RETRY_EXHAUSTED: entry(500, "job", "This generation failed after every automatic retry.", "Review the failure reason, fix the cause, then start a new generation."),
  JOB_WORKER_UNAVAILABLE: entry(503, "job", "The background worker that processes generation jobs is not running, so this job cannot start.", "Start the worker process (npm run worker) and check the worker health dashboard. The job will be picked up automatically once the worker is running.", { retryable: true }),
  JOB_PARTIAL_FAILURE: entry(502, "job", "This generation only partially succeeded; some parts could not be generated.", "Review the warnings to see which parts were kept as-is, then retry if needed.", { logLevel: "warn" }),
  JOB_STREAM_DISCONNECTED: entry(502, "job", "The connection to the generation progress stream was lost.", "The job keeps running. Reconnect to continue watching its progress.", { retryable: true, logLevel: "warn" }),
  JOB_PAYLOAD_INVALID: entry(422, "validation", "The job is missing data it needs to run.", "Start a new generation from the project page.", { logLevel: "warn" }),
  JOB_NO_PROCESSOR: entry(500, "job", "No processor is registered for this job type, so the job could not be run.", "This is a server-side configuration problem. Share the reference ID with support."),
  JOB_STALE_RECOVERED: entry(409, "conflict", "This job was interrupted before it finished and has been re-queued.", "It will be processed again automatically; no action is needed.", { logLevel: "warn" }),
  MEMORY_NO_CONTENT: entry(422, "validation", "There is no chapter with content to extract memory from.", "Write or generate a chapter first, then extract memory.", { logLevel: "warn" }),
  HUMANIZATION_JOB_NOT_FOUND: entry(404, "not_found", "This humanization job does not exist, or it belongs to another account.", "Check your humanization history and open an existing job.", { logLevel: "warn" }),
  HUMANIZATION_CHANGE_NOT_FOUND: entry(404, "not_found", "That humanization change does not exist.", "Refresh the job and choose an existing change.", { logLevel: "warn" }),
  HUMANIZATION_VERSION_NOT_FOUND: entry(404, "not_found", "That humanization version does not exist.", "Refresh the version list and choose an existing version.", { logLevel: "warn" }),
  HUMANIZATION_FAILED: entry(502, "ai_provider", "The humanization could not be completed.", "Try again. If the problem persists, share the reference ID with support.", { retryable: true }),
  HUMANIZATION_LIMIT_REACHED: entry(403, "entitlement", "You have used all the humanizations included in your plan for this billing cycle.", "Upgrade your plan or wait for the next cycle.", { logLevel: "warn" }),

  // ─── Files, uploads, exports ─────────────────────────────────────────────
  FILE_UPLOAD_MISSING: entry(400, "file", "No file was received. The upload may have been interrupted.", "Select a file and upload it again.", { logLevel: "warn" }),
  FILE_UPLOAD_INTERRUPTED: entry(400, "file", "The file upload was interrupted before the whole file was received.", "Upload the file again on a stable connection.", { retryable: true, logLevel: "warn" }),
  FILE_UNSUPPORTED_FORMAT: entry(415, "file", "This file format is not supported.", "Upload a supported file type.", { logLevel: "warn" }),
  FILE_TOO_LARGE: entry(413, "file", "The file exceeds the maximum upload size.", "Compress or split the file, then upload it again.", { logLevel: "warn" }),
  FILE_CORRUPTED: entry(422, "file", "The uploaded file could not be processed because its contents are corrupted or unreadable. Upload another copy.", "Export the document again from its original application and upload the new copy.", { logLevel: "warn" }),
  FILE_EMPTY: entry(422, "file", "The uploaded document contains no text.", "Upload a document that contains text.", { logLevel: "warn" }),
  FILE_EXTRACTION_FAILED: entry(422, "file", "Taleora could not extract text from the uploaded document.", "Try a different file format, or copy the text into the editor directly.", { logLevel: "warn" }),
  FILE_ENCRYPTED: entry(422, "file", "The uploaded document is password-protected, so its text cannot be read.", "Remove the password from the document and upload it again.", { logLevel: "warn" }),
  FILE_NOT_FOUND: entry(404, "not_found", "The requested file does not exist.", "Generate or upload the file again.", { logLevel: "warn" }),
  FILE_STORAGE_NOT_CONFIGURED: entry(503, "configuration", "File storage is not configured for this deployment.", "Configure the storage credentials in the deployment environment and restart the application."),
  FILE_STORAGE_UNSUPPORTED: entry(503, "configuration", "This deployment cannot use local file storage because its filesystem is not shared between the web server and the worker.", "Configure Cloudinary (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) or a shared EXPORT_STORAGE_DIR, then restart the application."),
  FILE_PATH_INVALID: entry(400, "file", "The stored file path is not valid.", "Generate the file again.", { logLevel: "warn" }),
  COVER_GENERATION_FAILED: entry(502, "ai_provider", "The cover image could not be generated or stored.", "Try again. If the problem persists, check the image model and storage configuration.", { retryable: true }),
  FILE_STORAGE_AUTH_FAILED: entry(502, "storage", "The file storage provider rejected the configured credentials.", "Verify the storage credentials in the deployment environment and restart the application."),
  FILE_STORAGE_UNAVAILABLE: entry(503, "storage", "The file storage provider is unavailable, so the file could not be stored.", "Wait a moment and try again.", { retryable: true }),
  FILE_STORAGE_FAILED: entry(500, "storage", "The file could not be written to storage.", "Try again. If the problem persists, share the reference ID with support."),
  AVATAR_INVALID: entry(422, "validation", "The avatar must be an http(s) URL or an image data URL.", "Provide a valid image URL or upload an image file.", { logLevel: "warn" }),
  AVATAR_INVALID_DATA: entry(422, "validation", "The uploaded image data could not be decoded.", "Choose a different image file and upload it again.", { logLevel: "warn" }),
  AVATAR_TYPE_MISMATCH: entry(422, "validation", "The uploaded image content does not match its declared file type.", "Upload a valid PNG, JPEG, WebP or GIF image.", { logLevel: "warn" }),
  AVATAR_TOO_LARGE: entry(413, "file", "The avatar image exceeds the 4 MB limit.", "Resize or compress the image and upload it again.", { logLevel: "warn" }),
  EXPORT_FORMAT_UNSUPPORTED: entry(422, "validation", "The requested export format is not supported.", "Choose one of the supported formats: PDF, DOCX, EPUB or TXT.", { logLevel: "warn" }),
  EXPORT_NOT_READY: entry(409, "conflict", "The export is still being generated.", "Wait for the export to finish, then download it again.", { retryable: true, logLevel: "warn" }),
  EXPORT_GENERATION_FAILED: entry(500, "file", "The export file could not be generated.", "Try the export again. If the problem persists, try a different format or share the reference ID with support."),
  EXPORT_EMPTY_MANUSCRIPT: entry(422, "validation", "There is nothing to export because the project has no chapters with content.", "Write or generate at least one chapter with content, then export again.", { logLevel: "warn" }),

  // ─── Email ───────────────────────────────────────────────────────────────
  EMAIL_NOT_CONFIGURED: entry(503, "configuration", "Email delivery is unavailable because RESEND_API_KEY is not configured.", "Add RESEND_API_KEY to the deployment environment and restart the application."),
  EMAIL_DELIVERY_FAILED: entry(502, "email", "The email provider could not deliver the message.", "Try again in a moment. If the problem persists, check the email provider's status and configuration.", { retryable: true }),

  // ─── Generic / infrastructure ────────────────────────────────────────────
  NETWORK_ERROR: entry(503, "network", "Taleora could not reach a required network service.", "Check network connectivity and try again.", { retryable: true }),
  UPSTREAM_ERROR: entry(502, "network", "An upstream service returned an error, so the request could not be completed.", "Wait a moment and try again.", { retryable: true }),
  UPSTREAM_TIMEOUT: entry(504, "network", "An upstream service did not respond in time.", "Wait a moment and try again.", { retryable: true }),
  SERVICE_UNAVAILABLE: entry(503, "internal", "This service is temporarily unavailable.", "Wait a moment and try again.", { retryable: true }),
  INTERNAL_ERROR: entry(500, "internal", "Taleora could not complete this operation because of an unexpected server error.", "Try again. If the problem persists, share the reference ID with support."),
} as const satisfies Record<string, CatalogEntry>;

export type ErrorCode = keyof typeof ERROR_CATALOG;

/**
 * Legacy lowercase codes used by the previous `HttpError` helper and by third-party
 * errors. They are normalized to catalog codes so classification stays centralized.
 */
export const LEGACY_CODE_MAP: Record<string, ErrorCode> = {
  // request
  invalid_json: "INVALID_JSON",
  validation_failed: "VALIDATION_FAILED",
  invalid_request: "INVALID_REQUEST",
  method_not_allowed: "METHOD_NOT_ALLOWED",
  // auth / access
  unauthenticated: "UNAUTHENTICATED",
  unauthorized: "UNAUTHENTICATED",
  forbidden: "FORBIDDEN",
  csrf_failed: "CSRF_ORIGIN_UNTRUSTED",
  rate_limited: "RATE_LIMITED",
  email_invalid: "AUTH_EMAIL_INVALID",
  password_weak: "AUTH_PASSWORD_WEAK",
  email_exists: "AUTH_EMAIL_ALREADY_REGISTERED",
  invalid_credentials: "AUTH_INVALID_CREDENTIALS",
  account_suspended: "AUTH_ACCOUNT_SUSPENDED",
  account_deleted: "AUTH_ACCOUNT_DELETED",
  account_not_found: "USER_NOT_FOUND",
  current_password_wrong: "AUTH_CURRENT_PASSWORD_INCORRECT",
  password_unavailable: "AUTH_PASSWORD_CHANGE_UNAVAILABLE",
  password_wrong: "AUTH_PASSWORD_REQUIRED",
  invalid_token: "AUTH_TOKEN_INVALID",
  plan_missing: "FREE_PLAN_MISSING",
  // resources
  not_found: "RESOURCE_NOT_FOUND",
  conflict: "CONFLICT",
  version_conflict: "VERSION_CONFLICT",
  stale_version: "VERSION_CONFLICT",
  self_change_forbidden: "SELF_CHANGE_FORBIDDEN",
  invalid_url: "VALIDATION_FAILED",
  cross_provider_fallback_forbidden: "VALIDATION_FAILED",
  encryption_not_configured: "ENCRYPTION_KEY_MISSING",
  disabled: "AI_PROVIDER_DISABLED",
  avatar_too_large: "AVATAR_TOO_LARGE",
  // entitlements / payments
  insufficient_credits: "INSUFFICIENT_CREDITS",
  project_limit: "PLAN_LIMIT_REACHED",
  chapter_limit: "PLAN_LIMIT_REACHED",
  humanization_limit: "HUMANIZATION_LIMIT_REACHED",
  export_not_allowed: "EXPORT_NOT_ALLOWED",
  not_configured: "ENV_MISSING",
  invalid_signature: "PAYMENT_WEBHOOK_SIGNATURE_INVALID",
  // ai
  assignment_missing: "AI_NOT_CONFIGURED",
  model_not_found: "AI_MODEL_NOT_FOUND",
  model_disabled: "AI_MODEL_DISABLED",
  provider_not_found: "AI_PROVIDER_NOT_FOUND",
  provider_disabled: "AI_PROVIDER_DISABLED",
  task_unsupported: "AI_TASK_UNSUPPORTED",
  provider_unhealthy: "AI_PROVIDER_UNAVAILABLE",
  all_models_failed: "AI_ALL_MODELS_FAILED",
  image_not_supported: "AI_IMAGE_NOT_SUPPORTED",
  streaming_not_supported: "AI_STREAMING_NOT_SUPPORTED",
  // jobs
  job_not_found: "JOB_NOT_FOUND",
  not_ready: "EXPORT_NOT_READY",
  // infrastructure
  internal_error: "INTERNAL_ERROR",
  upstream_error: "UPSTREAM_ERROR",
  timeout: "UPSTREAM_TIMEOUT",
};

export function isKnownErrorCode(code: unknown): code is ErrorCode {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code);
}

/** Normalize a possibly-legacy code to a catalog code. */
export function normalizeErrorCode(code: unknown, fallback: ErrorCode = "INTERNAL_ERROR"): ErrorCode {
  if (isKnownErrorCode(code)) return code;
  if (typeof code === "string") {
    const mapped = LEGACY_CODE_MAP[code.toLowerCase()];
    if (mapped) return mapped;
  }
  return fallback;
}

export function catalogEntry(code: string): CatalogEntry {
  return (ERROR_CATALOG as Record<string, CatalogEntry>)[code] ?? ERROR_CATALOG.INTERNAL_ERROR;
}
