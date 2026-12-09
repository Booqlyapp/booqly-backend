import { Router } from 'express';
import { handleStripeWebhook } from '../controllers/webhook.controller';
import { handleBrevoInboundEmail } from '../controllers/support_inbound_email.controller';

const router = Router();

// Stripe webhook endpoint (no auth required, Stripe signature verification instead)
router.post('/stripe', handleStripeWebhook);

// Brevo inbound parse → support ticket thread (not in-app chat)
router.post('/brevo/inbound', handleBrevoInboundEmail);

export default router;
