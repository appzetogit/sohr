import { z } from 'zod';
import { ValidationError } from '../../../../core/auth/errors.js';

const schema = z.object({
    referralRewardUser: z.number().min(0).optional(),
    referralRewardDelivery: z.number().min(0).optional(),
    referralLimitUser: z.number().min(0).optional(),
    referralLimitDelivery: z.number().min(0).optional(),
    // Blank clears the link. Must be http(s) so we never hand the app a junk scheme.
    referralLinkUser: z
        .string()
        .max(500)
        .refine((v) => v === '' || /^https?:\/\/\S+$/i.test(v), 'referralLinkUser must be a valid http(s) URL')
        .optional(),
    referralLinkDelivery: z
        .string()
        .max(500)
        .refine((v) => v === '' || /^https?:\/\/\S+$/i.test(v), 'referralLinkDelivery must be a valid http(s) URL')
        .optional(),
    orderCommissionEnabled: z.boolean().optional(),
    orderCommissionPercent: z.number().min(0).max(100, 'Commission percent cannot exceed 100').optional(),
    orderCommissionRepeatPercent: z.number().min(0).max(100, 'Commission percent cannot exceed 100').optional(),
    orderCommissionFundedBy: z.enum(['platform', 'restaurant']).optional(),
    orderCommissionValidityDays: z.number().int().min(0).optional(),
    orderCommissionMaxOrders: z.number().int().min(0).optional(),
    orderCommissionMaxPerOrder: z.number().min(0).optional(),
    orderCommissionMaxPerReferee: z.number().min(0).optional(),
    orderCommissionMinOrderValue: z.number().min(0).optional(),
    orderCommissionReverseOnRefund: z.boolean().optional(),
    orderCommissionAllowNegativeBalance: z.boolean().optional(),
    isActive: z.boolean().optional()
});

const NUMERIC_COMMISSION_FIELDS = [
    'orderCommissionPercent',
    'orderCommissionRepeatPercent',
    'orderCommissionValidityDays',
    'orderCommissionMaxOrders',
    'orderCommissionMaxPerOrder',
    'orderCommissionMaxPerReferee',
    'orderCommissionMinOrderValue'
];
const BOOLEAN_COMMISSION_FIELDS = [
    'orderCommissionEnabled',
    'orderCommissionReverseOnRefund',
    'orderCommissionAllowNegativeBalance'
];

export const validateReferralSettingsUpsertDto = (body) => {
    const normalized = {
        referralRewardUser: body?.referralRewardUser !== undefined ? Number(body.referralRewardUser) : undefined,
        referralRewardDelivery: body?.referralRewardDelivery !== undefined ? Number(body.referralRewardDelivery) : undefined,
        referralLimitUser: body?.referralLimitUser !== undefined ? Number(body.referralLimitUser) : undefined,
        referralLimitDelivery: body?.referralLimitDelivery !== undefined ? Number(body.referralLimitDelivery) : undefined,
        referralLinkUser: body?.referralLinkUser !== undefined ? String(body.referralLinkUser).trim() : undefined,
        referralLinkDelivery: body?.referralLinkDelivery !== undefined ? String(body.referralLinkDelivery).trim() : undefined,
        isActive: body?.isActive !== undefined ? Boolean(body.isActive) : undefined,
        orderCommissionFundedBy:
            body?.orderCommissionFundedBy !== undefined ? String(body.orderCommissionFundedBy) : undefined
    };
    for (const key of NUMERIC_COMMISSION_FIELDS) {
        if (body?.[key] !== undefined && body[key] !== '') normalized[key] = Number(body[key]);
    }
    for (const key of BOOLEAN_COMMISSION_FIELDS) {
        if (body?.[key] !== undefined) normalized[key] = body[key] === true || body[key] === 'true';
    }

    const result = schema.safeParse(normalized);
    if (!result.success) {
        throw new ValidationError(result.error.errors[0].message);
    }
    return result.data;
};

