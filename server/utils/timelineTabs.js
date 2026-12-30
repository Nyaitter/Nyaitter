'use strict';

// Global chronological "all / Recent" is retired. The default is the real recommendation feed.
const TIMELINE_TABS = Object.freeze(['foryou', 'following', 'friends', 'announce']);
function assertTimelineTab(value = 'foryou') {
  if (value === 'all' || value === 'recent') {
    throw Object.assign(new Error('Global recent timeline has been removed'), {statusCode:410,code:'global_timeline_removed'});
  }
  if (!TIMELINE_TABS.includes(value)) {
    throw Object.assign(new Error('Invalid timeline tab'), {statusCode:400,code:'invalid_timeline_tab'});
  }
  return value;
}
module.exports={TIMELINE_TABS,assertTimelineTab};
