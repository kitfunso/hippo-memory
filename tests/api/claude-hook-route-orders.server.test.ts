import { describeOrders, SAMPLED_MODES } from '../_helpers/route-order-suite.js';

// Every 20th order with the pilot holdout on and with dedupe off; the claude-hook-route-orders-*-first files hold the default dedupe table.
describeOrders(SAMPLED_MODES);
