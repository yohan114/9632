'use strict';

// ===========================================================================
// Purchasing & Procurement Flow — pure channel/priority/road metadata helpers.
// All database queries execute through src/db/repos/purchasingPostgres.js (PostgreSQL 16+).
// ===========================================================================

const { hasCap } = require('./auth');

const PRIORITIES = ['P1_CRITICAL', 'P2_URGENT', 'P3_ROUTINE', 'P4_LOW'];
const PRIORITY_LABELS = {
  P1_CRITICAL: 'P1 Breakdown',
  P2_URGENT: 'P2 Urgent',
  P3_ROUTINE: 'P3 Routine',
  P4_LOW: 'P4 Stock',
};
const PRIORITY_BADGES = {
  P1_CRITICAL: 'red',
  P2_URGENT: 'amber',
  P3_ROUTINE: '',
  P4_LOW: 'muted',
};

const CHANNELS = ['head_office', 'local_purchase'];
const CHANNEL_LABEL = { head_office: 'Head Office', local_purchase: 'Local Purchase' };

function channelsFor(user) {
  if (!user) return [];
  if (hasCap(user, 'purchasing.all_channels')) return CHANNELS.slice();
  const mine = [];
  if (hasCap(user, 'purchasing.head_office')) mine.push('head_office');
  if (hasCap(user, 'purchasing.local')) mine.push('local_purchase');
  return mine;
}

const seesBoth = (user) => channelsFor(user).length === CHANNELS.length;

function roadOf(x) {
  const isApproved = x.approval_status === 'approved' || x.purchase_requested_at != null;
  const isAssigned = !!x.purchase_source;
  const isPrioritized = x.buying_priority === 'P1_CRITICAL' || x.buying_priority === 'P2_URGENT' || !!x.priority_updated_at;
  const isBought = !!x.purchased_at || Number(x.qty_received) > 0;
  const isReceived = Number(x.qty_received) >= Number(x.qty) - 0.001 ? 'done' : (Number(x.qty_received) > 0 ? 'part' : 'todo');
  const isPriced = Number(x.qty_received) === 0 ? 'todo' : (Number(x.unpriced_grns) > 0 ? 'now' : 'done');

  let orderState = 'todo';
  if (isBought) orderState = 'done';
  else if (isApproved && isAssigned) orderState = 'now';

  const destName = x.target_store_name || (x.purchase_source === 'head_office' ? 'Central Main Store' : (x.workshop_name ? `${x.workshop_name} Store` : 'Main Workshop Store'));

  return [
    { key: 'approved', label: 'Approved', state: isApproved ? 'done' : 'now' },
    { key: 'assigned', label: isAssigned ? (CHANNEL_LABEL[x.purchase_source] || 'Assigned') : 'Assign Channel', state: isAssigned ? 'done' : 'now' },
    { key: 'destination', label: destName, state: x.target_store_name ? 'done' : 'part' },
    { key: 'priority', label: PRIORITY_LABELS[x.buying_priority] || 'Routine', state: isPrioritized ? 'done' : 'part' },
    { key: 'ordered', label: 'Ordered', state: orderState },
    { key: 'received', label: 'Received', state: isReceived },
    { key: 'priced', label: 'Priced', state: isPriced },
  ];
}

module.exports = {
  PRIORITIES,
  PRIORITY_LABELS,
  PRIORITY_BADGES,
  CHANNELS,
  CHANNEL_LABEL,
  channelsFor,
  seesBoth,
  roadOf,
};
