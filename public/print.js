// SPDX-License-Identifier: AGPL-3.0-or-later
// The printable page of a record (views.mjs printView): the Print button and the boxes that switch what is included.
document.getElementById('p-print').addEventListener('click', () => window.print());
for (const b of document.querySelectorAll('[data-show]')) b.addEventListener('change', () => document.body.classList.toggle('show-' + b.dataset.show, b.checked));
for (const b of document.querySelectorAll('[data-body]')) b.addEventListener('change', () => document.body.classList.toggle(b.dataset.body, b.checked));
