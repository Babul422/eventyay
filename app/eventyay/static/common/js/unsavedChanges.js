/**
 * Centralized in-app unsaved-changes navigation guard.
 *
 * Tracks genuinely persistent user-editable POST forms via WeakMap and
 * registered editor checkers (e.g. the PDF ticket/badge editor), prompting
 * with an application-level confirmation dialog before in-app link
 * navigation instead of disruptive native `beforeunload` browser popups.
 */

const formSnapshots = new WeakMap();
const userEditedForms = new WeakSet();
const customCheckers = new Set();

let isNavigating = false;
let isSubmitting = false;
let pendingPrompt = null;

function gettextSafe(msgid) {
    if (typeof gettext === 'function') {
        return gettext(msgid);
    }
    return msgid;
}

function isIgnoredField(field) {
    if (!field || !field.name) {
        return true;
    }
    if (field.name === 'csrfmiddlewaretoken' || field.disabled) {
        return true;
    }
    const type = (field.type || '').toLowerCase();
    if (type === 'hidden' || type === 'submit' || type === 'button' || type === 'reset' || type === 'image') {
        return true;
    }
    if (field.hasAttribute('data-unsaved-ignore') || field.closest('[data-unsaved-ignore]')) {
        return true;
    }
    return false;
}

function shouldTrackForm(form) {
    if (!form || form.tagName !== 'FORM') {
        return false;
    }
    if ((form.getAttribute('method') || 'get').toLowerCase() !== 'post') {
        return false;
    }
    if (
        form.hasAttribute('data-unsaved-ignore') ||
        form.hasAttribute('data-asynctask') ||
        form.hasAttribute('data-asynctask-download') ||
        form.hasAttribute('data-asynctask-print') ||
        form.hasAttribute('data-import-task') ||
        form.classList.contains('filter-form') ||
        form.classList.contains('gc-filter-form') ||
        form.getAttribute('role') === 'search'
    ) {
        return false;
    }
    // Export forms (e.g. Orga speaker/session/review exports) configure an
    // on-demand download rather than persistent state.
    if (form.querySelector('input[name="action"][value="export"]')) {
        return false;
    }
    const action = (form.getAttribute('action') || '').toLowerCase();
    if (action.includes('/export')) {
        return false;
    }
    return Boolean(form.querySelector('button:not([type="button"]):not([type="reset"]), input[type="submit"]'));
}

function snapshotForm(form) {
    const groups = new Map();
    for (const field of Array.from(form.elements)) {
        if (isIgnoredField(field)) {
            continue;
        }
        const existing = groups.get(field.name);
        if (existing) {
            existing.push(field);
        } else {
            groups.set(field.name, [field]);
        }
    }

    const snapshot = new Map();
    for (const [name, fields] of groups.entries()) {
        const first = fields[0];
        const type = (first.type || '').toLowerCase();

        if (type === 'checkbox') {
            if (fields.length > 1) {
                snapshot.set(
                    name,
                    fields
                        .filter((f) => f.checked)
                        .map((f) => f.value)
                        .sort(),
                );
            } else {
                snapshot.set(name, Boolean(first.checked));
            }
        } else if (type === 'radio') {
            const checked = fields.find((f) => f.checked);
            snapshot.set(name, checked ? checked.value : '');
        } else if (first.tagName === 'SELECT' && first.multiple) {
            snapshot.set(
                name,
                Array.from(first.options)
                    .filter((opt) => opt.selected)
                    .map((opt) => opt.value)
                    .sort(),
            );
        } else if (type === 'file') {
            snapshot.set(
                name,
                Array.from(first.files || [])
                    .map((f) => `${f.name}:${f.size}`)
                    .join('|'),
            );
        } else {
            snapshot.set(name, String(first.value ?? ''));
        }
    }
    return snapshot;
}

function snapshotsEqual(baseline, current) {
    if (!baseline || !current) {
        return true;
    }
    if (baseline.size !== current.size) {
        return false;
    }
    for (const [key, baseVal] of baseline.entries()) {
        if (!current.has(key)) {
            return false;
        }
        const currVal = current.get(key);
        if (Array.isArray(baseVal) || Array.isArray(currVal)) {
            if (!Array.isArray(baseVal) || !Array.isArray(currVal) || baseVal.length !== currVal.length) {
                return false;
            }
            for (let i = 0; i < baseVal.length; i += 1) {
                if (baseVal[i] !== currVal[i]) {
                    return false;
                }
            }
        } else if (baseVal !== currVal) {
            return false;
        }
    }
    return true;
}

function isFormDirty(form) {
    if (!form || !form.isConnected) {
        return false;
    }
    const baseline = formSnapshots.get(form);
    if (!baseline) {
        return false;
    }
    return !snapshotsEqual(baseline, snapshotForm(form));
}

function trackForm(form) {
    if (!shouldTrackForm(form) || formSnapshots.has(form)) {
        return;
    }
    formSnapshots.set(form, snapshotForm(form));

    const markUserEdited = (event) => {
        if (event.isTrusted) {
            userEditedForms.add(form);
        }
    };
    form.addEventListener('input', markUserEdited);
    form.addEventListener('change', markUserEdited);

    // Re-capture baseline once initial widget setup (Choices.js, datepickers,
    // permission toggles) settles, unless the user already edited the form.
    window.setTimeout(() => {
        if (!userEditedForms.has(form) && form.isConnected) {
            formSnapshots.set(form, snapshotForm(form));
        }
    }, 0);

    form.addEventListener('submit', (event) => {
        if (event.defaultPrevented) {
            return;
        }
        isSubmitting = true;
        window.setTimeout(() => {
            isSubmitting = false;
        }, 5000);
    });
}

function hasUnsavedChanges() {
    for (const form of document.querySelectorAll('form')) {
        if (formSnapshots.has(form) && isFormDirty(form)) {
            return true;
        }
    }
    for (const checker of customCheckers) {
        try {
            if (checker()) {
                return true;
            }
        } catch (err) {
            console.warn('unsavedChanges: custom checker failed', err);
        }
    }
    return false;
}

function showFallbackDialog(options) {
    let dialog = document.getElementById('eventyay-unsaved-changes-dialog');
    if (!dialog) {
        dialog = document.createElement('dialog');
        dialog.id = 'eventyay-unsaved-changes-dialog';
        dialog.className = 'pretix-confirm-dialog';
        dialog.innerHTML = `
            <div class="pretix-confirm-dialog__content">
                <h4 class="pretix-confirm-dialog__title"></h4>
                <p class="pretix-confirm-dialog__message"></p>
                <div class="pretix-confirm-dialog__actions text-right">
                    <button type="button" class="btn btn-default" data-unsaved-cancel></button>
                    <button type="button" class="btn btn-danger" data-unsaved-confirm></button>
                </div>
            </div>
        `;
        document.body.appendChild(dialog);
    }

    if (typeof dialog.showModal !== 'function') {
        return Promise.resolve(window.confirm(options.message));
    }

    dialog.querySelector('.pretix-confirm-dialog__title').textContent = options.title;
    dialog.querySelector('.pretix-confirm-dialog__message').textContent = options.message;
    const cancelBtn = dialog.querySelector('[data-unsaved-cancel]');
    const confirmBtn = dialog.querySelector('[data-unsaved-confirm]');
    cancelBtn.textContent = options.cancelLabel;
    confirmBtn.textContent = options.confirmLabel;

    return new Promise((resolve) => {
        const finish = (confirmed) => {
            confirmBtn.removeEventListener('click', onConfirm);
            cancelBtn.removeEventListener('click', onCancel);
            dialog.removeEventListener('cancel', onCancel);
            dialog.removeEventListener('click', onBackdropClick);
            if (dialog.open) {
                dialog.close();
            }
            resolve(confirmed);
        };
        const onConfirm = () => finish(true);
        const onCancel = () => finish(false);
        const onBackdropClick = (event) => {
            if (event.target === dialog) {
                finish(false);
            }
        };

        confirmBtn.addEventListener('click', onConfirm);
        cancelBtn.addEventListener('click', onCancel);
        dialog.addEventListener('cancel', onCancel);
        dialog.addEventListener('click', onBackdropClick);
        dialog.showModal();
        cancelBtn.focus();
    });
}

function confirmLeavePage() {
    if (pendingPrompt) {
        return pendingPrompt;
    }
    const options = {
        title: gettextSafe('Unsaved changes'),
        message: gettextSafe('You have unsaved changes. Are you sure you want to leave this page?'),
        confirmLabel: gettextSafe('Leave page'),
        cancelLabel: gettextSafe('Stay on page'),
        confirmClass: 'btn-danger',
    };
    const promptPromise =
        typeof window.showConfirmDialog === 'function'
            ? window.showConfirmDialog(options)
            : showFallbackDialog(options);

    pendingPrompt = Promise.resolve(promptPromise).finally(() => {
        pendingPrompt = null;
    });
    return pendingPrompt;
}

function isNavigableLink(link) {
    if (!link) {
        return false;
    }
    if (
        link.hasAttribute('download') ||
        link.getAttribute('target') === '_blank' ||
        link.hasAttribute('data-toggle') ||
        link.hasAttribute('data-bs-toggle') ||
        link.hasAttribute('data-unsaved-ignore') ||
        link.closest('[data-unsaved-ignore]')
    ) {
        return false;
    }
    const rawHref = (link.getAttribute('href') || '').trim();
    if (
        !rawHref ||
        rawHref.startsWith('#') ||
        rawHref.startsWith('javascript:') ||
        rawHref.startsWith('mailto:') ||
        rawHref.startsWith('tel:')
    ) {
        return false;
    }
    return true;
}

function handleDocumentClick(event) {
    if (
        isNavigating ||
        isSubmitting ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
    ) {
        return;
    }
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!isNavigableLink(link)) {
        return;
    }
    if (!hasUnsavedChanges()) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();

    confirmLeavePage().then((confirmed) => {
        if (!confirmed) {
            return;
        }
        isNavigating = true;
        window.location.assign(link.href);
    });
}

function refreshFormBaseline(form) {
    if (!form) {
        return;
    }
    if (shouldTrackForm(form)) {
        formSnapshots.set(form, snapshotForm(form));
    }
}

function scanForms(root = document) {
    if (!root || typeof root.querySelectorAll !== 'function') {
        return;
    }
    root.querySelectorAll('form').forEach(trackForm);
}

function registerChecker(checker) {
    if (typeof checker !== 'function') {
        return () => {};
    }
    customCheckers.add(checker);
    return () => {
        customCheckers.delete(checker);
    };
}

function initUnsavedChanges() {
    scanForms(document);
    document.addEventListener('click', handleDocumentClick);
    window.addEventListener('pageshow', () => {
        isNavigating = false;
        isSubmitting = false;
    });
}

window.eventyayUnsavedChanges = {
    hasUnsavedChanges,
    isFormDirty,
    refreshFormBaseline,
    registerChecker,
    scanForms,
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initUnsavedChanges, { once: true });
} else {
    initUnsavedChanges();
}

export {
    hasUnsavedChanges,
    isFormDirty,
    refreshFormBaseline,
    registerChecker,
    scanForms,
};
