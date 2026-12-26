'use strict';

class AttenApiError extends Error {
  constructor(status, statusText, body, parsed) {
    super(`Atten API error: ${status} ${statusText} (${parsed.code})`);
    this.name = 'AttenApiError';
    this.status = status;
    this.statusText = statusText;
    this.body = body;
    this.code = parsed.code;
    this.details = parsed.details || {};
    this.meta = parsed.meta || {};
    this.headers = null;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isUnauthorized() {
    return this.status === 401;
  }

  get isForbidden() {
    return this.status === 403;
  }

  get isAuthRequired() {
    return this.code === 'invalid_user' || this.code === 'user_required';
  }
}

module.exports = { AttenApiError };
