import { z } from 'zod';
import { RelayNestError } from '../utils/errors';

export function parseStrictBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new RelayNestError({
      httpStatus: 422,
      code: 'validation_failed',
      message: 'Request validation failed.',
      type: 'invalid_request_error',
      retryable: false,
      details: res.error.issues.map((i) => ({
        path: i.path.join('.') || 'body',
        message: i.message,
      })),
    });
  }
  return res.data;
}

export const AdapterTypeSchema = z.enum(['openai_compatible', 'gemini', 'generic_http']);
export const AuthTypeSchema = z.enum(['bearer', 'x_goog_api_key', 'custom_header']);
export const CostClassSchema = z.enum(['free', 'paid', 'unknown']);
export const EligibilityModeSchema = z.enum(['all_accounts', 'selected_accounts']);
export const SelectionStrategySchema = z.enum([
  'priority',
  'round_robin',
  'least_recently_used',
  'least_observed_usage',
]);

export const AccountCreateSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    owner_note: z.string().trim().max(256).nullable().optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const AccountUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    owner_note: z.string().trim().max(256).nullable().optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
    enabled: z.boolean().optional(),
    reset_health: z.boolean().optional(),
  })
  .strict();

export const AccountTestRequestSchema = z
  .object({
    credential_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const ProviderTestRequestSchema = z
  .object({
    account_id: z.string().trim().min(1).max(128).optional(),
    credential_id: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const ProviderCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    base_url: z.string().trim().min(8).max(512),
    adapter_type: AdapterTypeSchema,
    auth_type: AuthTypeSchema,
    auth_header_name: z.string().trim().min(1).max(64).nullable().optional(),
    request_path: z.string().trim().min(1).max(256).nullable().optional(),
    extra_headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
    timeout_ms: z.number().int().min(1000).max(120_000).optional(),
    fallback_enabled: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.auth_type === 'custom_header' && (!val.auth_header_name || val.auth_header_name.trim() === '')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['auth_header_name'],
        message: 'auth_header_name is required when auth_type is custom_header',
      });
    }
    if (val.request_path !== undefined && val.request_path !== null && !val.request_path.startsWith('/')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['request_path'],
        message: 'request_path must start with "/"',
      });
    }
  });

export const ProviderUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    base_url: z.string().trim().min(8).max(512).optional(),
    adapter_type: AdapterTypeSchema.optional(),
    auth_type: AuthTypeSchema.optional(),
    auth_header_name: z.string().trim().min(1).max(64).nullable().optional(),
    request_path: z.string().trim().min(1).max(256).nullable().optional(),
    extra_headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
    priority: z.number().int().min(1).max(10_000).optional(),
    timeout_ms: z.number().int().min(1000).max(120_000).optional(),
    fallback_enabled: z.boolean().optional(),
  })
  .strict();

export const CredentialCreateSchema = z
  .object({
    account_id: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(80),
    secret: z.string().trim().min(4).max(2048),
    enabled: z.boolean().optional(),
  })
  .strict();

export const CredentialUpdateSchema = z
  .object({
    account_id: z.string().trim().min(1).max(128).optional(),
    label: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
    reset_health: z.boolean().optional(),
  })
  .strict();

export const GroupRequiredCapabilitiesSchema = z
  .object({
    text_chat: z.literal(true),
    streaming: z.boolean().optional(),
    params: z.record(z.string(), z.boolean()).optional(),
    roles: z
      .object({
        system: z.boolean().optional(),
        user: z.boolean().optional(),
        assistant: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const GroupCreateSchema = z
  .object({
    public_id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/, 'Invalid public_id format')
      .refine((v) => v.toLowerCase() !== 'auto', 'public_id cannot be "auto"'),
    display_name: z.string().trim().min(1).max(120),
    required_capabilities: GroupRequiredCapabilitiesSchema.optional(),
    notes: z.string().max(1000).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const GroupUpdateSchema = z
  .object({
    public_id: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/, 'Invalid public_id format')
      .refine((v) => v.toLowerCase() !== 'auto', 'public_id cannot be "auto"')
      .optional(),
    display_name: z.string().trim().min(1).max(120).optional(),
    required_capabilities: GroupRequiredCapabilitiesSchema.optional(),
    notes: z.string().max(1000).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const ModelCapabilitiesSchema = z
  .object({
    text_chat: z.boolean(),
    streaming: z.boolean(),
    params: z.record(z.string(), z.boolean()),
    roles: z
      .object({
        system: z.boolean(),
        user: z.boolean(),
        assistant: z.boolean(),
      })
      .strict()
      .optional(),
    source: z.string().max(64).optional(),
    verified: z.boolean().optional(),
  })
  .strict();

export const GenericHttpMappingSchema = z
  .object({
    request: z
      .object({
        path: z.string().startsWith('/').max(256),
        body: z.record(z.string(), z.unknown()),
      })
      .strict(),
    response: z
      .object({
        text_path: z.string().min(1).max(256),
        finish_reason_path: z.string().min(1).max(256).optional(),
        usage: z
          .object({
            input: z.string().min(1).max(256).optional(),
            output: z.string().min(1).max(256).optional(),
            total: z.string().min(1).max(256).optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
    error: z
      .object({
        message_path: z.string().min(1).max(256).optional(),
        code_path: z.string().min(1).max(256).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const ModelCreateSchema = z
  .object({
    provider_id: z.string().trim().min(1).max(128),
    group_id: z.string().trim().min(1).max(128),
    upstream_model_id: z.string().trim().min(1).max(200),
    display_name: z.string().trim().min(1).max(120),
    cost_class: CostClassSchema.optional(),
    enabled: z.boolean().optional(),
    eligibility_mode: EligibilityModeSchema.optional(),
    eligible_account_ids: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    context_length: z.number().int().positive().max(10_000_000).nullable().optional(),
    max_output_tokens: z.number().int().positive().max(1_000_000).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ModelUpdateSchema = z
  .object({
    group_id: z.string().trim().min(1).max(128).optional(),
    upstream_model_id: z.string().trim().min(1).max(200).optional(),
    display_name: z.string().trim().min(1).max(120).optional(),
    cost_class: CostClassSchema.optional(),
    enabled: z.boolean().optional(),
    eligibility_mode: EligibilityModeSchema.optional(),
    eligible_account_ids: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
    capabilities: ModelCapabilitiesSchema.optional(),
    context_length: z.number().int().positive().max(10_000_000).nullable().optional(),
    max_output_tokens: z.number().int().positive().max(1_000_000).nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const ModelEligibleAccountsUpdateSchema = z
  .object({
    eligibility_mode: EligibilityModeSchema,
    eligible_account_ids: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  })
  .strict();

export const KeyCreateSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    rate_limit_per_min: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .strict();

export const KeyUpdateSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    enabled: z.boolean().optional(),
    rate_limit_per_min: z.number().int().min(1).max(1000).nullable().optional(),
  })
  .strict()
  .refine(
    (val) =>
      val.label !== undefined ||
      val.enabled !== undefined ||
      val.rate_limit_per_min !== undefined,
    {
      message:
        'At least one updatable field (label, enabled, rate_limit_per_min) must be provided.',
    },
  );

export const RoutingUpdateSchema = z
  .object({
    selection_strategy: SelectionStrategySchema.optional(),
    free_only: z.boolean().optional(),
    auto_routing_enabled: z.boolean().optional(),
    max_total_attempts: z.number().int().min(1).max(5).optional(),
    max_per_provider_attempts: z.number().int().min(1).max(5).optional(),
    request_timeout_ms: z.number().int().min(5000).max(120_000).optional(),
    cooldown_seconds: z.number().int().min(5).max(86_400).optional(),
    circuit_failure_threshold: z.number().int().min(1).max(50).optional(),
    circuit_window_seconds: z.number().int().min(60).max(3600).optional(),
    circuit_cooldown_seconds: z.number().int().min(30).max(3600).optional(),
  })
  .strict();

export const AlertThresholdsUpdateSchema = z
  .object({
    notice: z.number().int().min(1).max(100),
    warning: z.number().int().min(1).max(100),
    critical: z.number().int().min(1).max(100),
    emergency: z.number().int().min(1).max(100),
    limit: z.number().int().min(1).max(100),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!(v.notice <= v.warning && v.warning <= v.critical && v.critical <= v.emergency && v.emergency <= v.limit)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Thresholds must be non-decreasing: notice <= warning <= critical <= emergency <= limit',
      });
    }
  });

export const ALLOWED_EDITABLE_SETTING_KEYS = new Set([
  'gateway.default_rate_limit_per_min',
  'gateway.daily_rate_limit_per_key',
  'admin.default_rate_limit_per_min',
  'admin.ip_rate_limit_per_min',
  'admin.missing_ip_rate_limit_per_min',
  'rate_limit.cleanup_grace_seconds',
  'gateway.body_limit_bytes',
  'admin.body_limit_bytes',
  'gateway.min_attempt_budget_ms',
  'gateway.stream_idle_timeout_ms',
  'gateway.stream_max_duration_ms',
  'gateway.message_text_limit_chars',
  'gateway.token_estimation_enabled',
  'metrics.refresh_interval_seconds',
  'metrics.local_stale_after_seconds',
  'usage.retention_days',
  'gateway_requests.retention_days',
  'hosting_metrics.retention_days',
  'audit.retention_days',
  'alerts.retention_days',
  'security.provider_host_allowlist',
  'security.d1_write_guard_enabled',
  'plan.workers',
  'plan.d1',
  'plan.kv',
  'platform.max_request_duration_ms',
  'platform.max_stream_duration_ms',
]);

export const SettingsUpdateSchema = z
  .object({
    updates: z.record(z.string(), z.unknown()),
  })
  .strict();

export const BackupImportSchema = z
  .object({
    schema_version: z.union([z.literal(1), z.literal(2)]),
    exported_at: z.number().int().optional(),
    credential_restore_supported: z.boolean().optional(),
    warnings: z.array(z.string()).optional(),
    providers: z
      .array(
        z
          .object({
            id: z.string().min(1),
            name: z.string().min(1).max(80),
            base_url: z.string().min(8).max(512),
            adapter_type: AdapterTypeSchema,
            auth_type: AuthTypeSchema,
            auth_header_name: z.string().nullable().optional(),
            request_path: z.string().nullable().optional(),
            extra_headers_json: z.string().optional(),
            enabled: z.number().int().min(0).max(1),
            priority: z.number().int().min(1).max(10_000),
            timeout_ms: z.number().int().min(1000).max(120_000),
            fallback_enabled: z.number().int().min(0).max(1),
          })
          .strict(),
      )
      .optional(),
    accounts: z
      .array(
        z
          .object({
            id: z.string().min(1),
            provider_id: z.string().min(1),
            label: z.string().trim().min(1).max(80),
            owner_note: z.string().trim().max(256).nullable().optional(),
            priority: z.number().int().min(1).max(10_000).optional(),
            enabled: z.number().int().min(0).max(1),
          })
          .strict(),
      )
      .optional(),
    fallback_groups: z
      .array(
        z
          .object({
            id: z.string().min(1),
            public_id: z.string().min(1).max(128).refine((v) => v.toLowerCase() !== 'auto'),
            display_name: z.string().min(1).max(120),
            required_capabilities_json: z.string(),
            notes: z.string().nullable().optional(),
            enabled: z.number().int().min(0).max(1),
          })
          .strict(),
      )
      .optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().min(1),
            provider_id: z.string().min(1),
            group_id: z.string().min(1),
            upstream_model_id: z.string().min(1).max(200),
            display_name: z.string().min(1).max(120),
            cost_class: CostClassSchema,
            enabled: z.number().int().min(0).max(1),
            eligibility_mode: EligibilityModeSchema.optional(),
            capabilities_json: z.string(),
            context_length: z.number().int().positive().nullable().optional(),
            max_output_tokens: z.number().int().positive().nullable().optional(),
            metadata_json: z.string().optional(),
          })
          .strict(),
      )
      .optional(),
    model_account_eligibility: z
      .array(
        z
          .object({
            model_id: z.string().min(1),
            account_id: z.string().min(1),
          })
          .strict(),
      )
      .optional(),
    routing_policy: RoutingUpdateSchema.optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    gateway_client_labels: z
      .array(
        z.object({
          id: z.string(),
          label: z.string(),
          key_prefix: z.string(),
          key_last4: z.string(),
          enabled: z.boolean(),
          rate_limit_per_min: z.number().nullable().optional(),
        }),
      )
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.schema_version === 1) {
      if (val.accounts && val.accounts.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['accounts'],
          message: 'accounts array is only supported in schema_version 2 backups.',
        });
      }
      if (val.model_account_eligibility && val.model_account_eligibility.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['model_account_eligibility'],
          message: 'model_account_eligibility is only supported in schema_version 2 backups.',
        });
      }
    }
  });
