// SPDX-License-Identifier: AGPL-3.0-or-later
// The Tabella account these nodes act as: where Tabella is, and a personal API key (My account → API keys).
class TabellaApi {
  constructor() {
    this.name = 'tabellaApi';
    this.displayName = 'Tabella API';
    this.documentationUrl = 'https://github.com/pwelty/tabella';
    this.properties = [
      { displayName: 'Tabella Address', name: 'baseUrl', type: 'string', default: '', placeholder: 'https://tabella.example.org', description: 'Where Tabella is reached from n8n, without a trailing slash. On the same Docker network this can be http://tabella:4318.' },
      { displayName: 'API Key', name: 'apiKey', type: 'string', typeOptions: { password: true }, default: '', description: 'Made in Tabella under My account → API keys. Use a read & write key for anything but Find and Get; the trigger needs one too.' },
    ];
    this.authenticate = { type: 'generic', properties: { headers: { Authorization: '=Bearer {{$credentials.apiKey}}' } } };
    this.test = { request: { baseURL: '={{$credentials.baseUrl.replace(/\\/$/, "")}}', url: '/api/v1/me' } };
  }
}
module.exports = { TabellaApi };
