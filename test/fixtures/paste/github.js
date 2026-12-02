// A comment box built the way GitHub's is: a textarea with @github/paste-markdown installed, under
// a strict Content Security Policy that also enforces Trusted Types, as GitHub's does. A page that
// enforces them has to give its libraries a default policy, since they all build DOM from strings;
// this one passes HTML through, which stands in for the sanitizer a real site runs.
// The page reports what its paste handler was given, and what the field holds after it ran.

import { subscribe } from '@github/paste-markdown';

trustedTypes.createPolicy('default', { createHTML: (html) => html, createScript: (script) => script, createScriptURL: (url) => url });

const field = document.getElementById('comment');
const report = (name, data) =>
  fetch(`/report/${name}`, { method: 'POST', body: JSON.stringify(data) }).catch(() => {});

subscribe(field);

for (const type of ['input', 'change']) {
  field.addEventListener(type, () => report('github', { value: field.value }));
}

field.addEventListener('paste', (event) => {
  const clipboard = event.clipboardData;
  report('github-paste', {
    types: clipboard ? [...clipboard.types].join(',') : '',
    text: clipboard ? clipboard.getData('text/plain') : '',
    html: clipboard ? clipboard.getData('text/html') : '',
  });
  // paste-markdown's handlers ran before this one: say whether the page took the event, and what
  // the field holds once they are done.
  report('github-taken', { taken: String(event.defaultPrevented) });
  queueMicrotask(() => report('github', { value: field.value }));
});
