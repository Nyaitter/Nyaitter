'use strict';

const {
  countEffectiveCharacters,
  expandAbbreviatedTags,
  validateNyarkDown,
  resolveBracketTagName,
  resolveStandaloneTagName,
  BRACKET_TAG_NAMES,
  STANDALONE_TAG_NAMES,
} = require('../../nap_modules/nyaitter/nyarkdown/dist/index.cjs');

module.exports = {
  countEffectiveCharacters,
  expandAbbreviatedTags,
  validateNyarkDown,
  resolveBracketTagName,
  resolveStandaloneTagName,
  BRACKET_TAG_NAMES,
  STANDALONE_TAG_NAMES,
};
