'use strict';

const TENURE_REWARD_ID = 'reward:months_with_nyaitter';

function isRewardRevoked(user, id) {
  return Array.isArray(user?.reward_badges) && user.reward_badges.some(entry => entry?.revoked_reward === id);
}

module.exports = { TENURE_REWARD_ID, isRewardRevoked };
