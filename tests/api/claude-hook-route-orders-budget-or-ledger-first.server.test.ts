import { describeDefaultOrders } from '../_helpers/route-order-suite.js';

// The default dedupe orders that start with the budget or the ledger; the table splits by first event so no file runs past about 20 s.
describeDefaultOrders('budget or ledger');
