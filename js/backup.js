// Backup semanal. O arquivo leva o banco inteiro. A limpeza só roda depois
// do download e só tira torre inativa e histórico com 7 dias ou mais.

const BACKUP_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUP_GRACE_MS = 5 * 60 * 1000;
const BACKUP_STAMP_KEY = 'anbu_backup_em';
const BACKUP_SNOOZE_KEY = 'anbu_backup_adiado';
const BACKUP_BATCH = 200;

let backupState = null;
let backupBusy = false;

function backupNowMs() {
    const now = typeof getEstimatedServerTime === 'function' ? getEstimatedServerTime() : new Date();
    return now.getTime();
}

function backupInstant(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof parseUtcInstant === 'function') {
        const parsed = parseUtcInstant(value);
        if (parsed) return parsed.getTime();
    }
    const ms = Date.parse(String(value || ''));
    return Number.isFinite(ms) ? ms : NaN;
}

function towerIsActive(torre, nowMs) {
    if (!torre || typeof torre !== 'object' || torre.removida === true) return false;
    const end = backupInstant(typeof torre.horarioFinalizacaoMs === 'number' ? torre.horarioFinalizacaoMs : torre.horarioFinalizacao);
    return Number.isFinite(end) && end > nowMs - BACKUP_GRACE_MS;
}

function auditIsRecent(event, nowMs) {
    const em = backupInstant(event && event.em);
    return Number.isFinite(em) && nowMs - em < BACKUP_WEEK_MS;
}

function backupIsDue(stamp, nowMs) {
    const then = backupInstant(stamp);
    if (!Number.isFinite(then)) return true;
    return nowMs - then >= BACKUP_WEEK_MS;
}

function splitBackup(towers, audit, nowMs) {
    const ativas = {};
    const arquivadas = {};
    const recente = {};
    const antiga = {};
    Object.keys(towers || {}).forEach((id) => {
        const torre = towers[id];
        if (towerIsActive(torre, nowMs)) ativas[id] = torre;
        else arquivadas[id] = torre;
    });
    Object.keys(audit || {}).forEach((id) => {
        const event = audit[id];
        if (auditIsRecent(event, nowMs)) recente[id] = event;
        else antiga[id] = event;
    });
    return { ativas: ativas, arquivadas: arquivadas, recente: recente, antiga: antiga };
}

function backupFilename(nowMs) {
    const day = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Sao_Paulo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).format(new Date(nowMs));
    return `farmtower-backup-${/^\d{4}-\d{2}-\d{2}$/.test(day) ? day : 'evento'}.json`;
}

function backupDocument(payload, plan, nowMs) {
    return {
        versao: 1,
        geradoEm: new Date(nowMs).toISOString(),
        resumo: {
            torresAtivas: Object.keys(plan.ativas).length,
            torresFora: Object.keys(plan.arquivadas).length,
            historicoRecente: Object.keys(plan.recente).length,
            historicoAntigo: Object.keys(plan.antiga).length,
            usuarios: Object.keys(payload.usuarios || {}).length
        },
        usuarios: payload.usuarios || {},
        servidores: payload.servidores || {},
        torres: payload.towers || {},
        auditoria: payload.audit || {}
    };
}

function backupDeletePaths(plan) {
    return Object.keys(plan.arquivadas).map((id) => `towers/${id}`).concat(Object.keys(plan.antiga).map((id) => `audit/${id}`));
}

function downloadBackupDocument(doc, filename) {
    const blob = new Blob([JSON.stringify(doc)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function rememberBackupStamp(iso) {
    try { localStorage.setItem(BACKUP_STAMP_KEY, iso); } catch (ignore) { /* navegador sem armazenamento */ }
    if (typeof database === 'undefined') return Promise.resolve();
    return database.ref('config/manutencao').set({ ultimaLimpeza: iso }).catch(() => {});
}

function readBackupStamp() {
    let local = '';
    try { local = localStorage.getItem(BACKUP_STAMP_KEY) || ''; } catch (ignore) { local = ''; }
    if (typeof database === 'undefined') return Promise.resolve(local);
    return database.ref('config/manutencao/ultimaLimpeza').once('value').then((snap) => {
        const remote = snap.val();
        const remoteMs = backupInstant(remote);
        const localMs = backupInstant(local);
        if (typeof remote === 'string' && Number.isFinite(remoteMs) && (!Number.isFinite(localMs) || remoteMs >= localMs)) {
            try { localStorage.setItem(BACKUP_STAMP_KEY, remote); } catch (ignore) { /* ignora */ }
            return remote;
        }
        return local;
    }).catch(() => local);
}

function ensureBackupModal() {
    if (document.getElementById('backupModal')) return;
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'backupModal';
    overlay.addEventListener('click', (event) => {
        if (event.target === overlay && !backupBusy) closeBackupModal();
    });
    const content = document.createElement('div');
    content.className = 'modal-content modal-account';
    content.innerHTML = `
        <div class="modal-header">
            <h2 id="backupModalTitle"></h2>
            <button class="modal-close" type="button" id="backupModalClose">✕</button>
        </div>
        <div class="modal-body">
            <p class="ranking-hint" id="backupHint"></p>
            <p class="alliance-lead" id="backupCounts"></p>
            <p class="account-message" id="backupMessage"></p>
            <div class="backup-actions">
                <button type="button" class="btn btn-view" id="backupDownload"></button>
                <button type="button" class="btn btn-submit" id="backupClean"></button>
                <button type="button" class="btn-account" id="backupLater"></button>
            </div>
        </div>`;
    overlay.appendChild(content);
    document.body.appendChild(overlay);
    document.getElementById('backupModalClose').addEventListener('click', () => {
        if (!backupBusy) closeBackupModal();
    });
    document.getElementById('backupDownload').addEventListener('click', () => runBackup(false));
    document.getElementById('backupClean').addEventListener('click', () => runBackup(true));
    document.getElementById('backupLater').addEventListener('click', () => {
        try { sessionStorage.setItem(BACKUP_SNOOZE_KEY, '1'); } catch (ignore) { /* ignora */ }
        closeBackupModal();
    });
}

function backupMessage(text, ok) {
    const element = document.getElementById('backupMessage');
    if (!element) return;
    element.textContent = text || '';
    element.style.color = ok ? '#0a58ca' : (text ? '#dc3545' : '');
}

function renderBackupModal() {
    const title = document.getElementById('backupModalTitle');
    const hint = document.getElementById('backupHint');
    const counts = document.getElementById('backupCounts');
    const download = document.getElementById('backupDownload');
    const clean = document.getElementById('backupClean');
    const later = document.getElementById('backupLater');
    if (title) title.textContent = getTranslation('backup_modal_title');
    if (hint) hint.textContent = getTranslation('backup_hint');
    if (download) download.textContent = getTranslation('backup_download');
    if (clean) clean.textContent = getTranslation('backup_clean');
    if (later) later.textContent = getTranslation('backup_later');
    const state = backupState;
    if (!state) {
        if (counts) counts.textContent = getTranslation('backup_loading');
        if (download) download.disabled = true;
        if (clean) clean.disabled = true;
        return;
    }
    const plan = state.plan;
    if (counts) {
        counts.textContent = getTranslation('backup_counts', {
            active: Object.keys(plan.ativas).length,
            archived: Object.keys(plan.arquivadas).length,
            recent: Object.keys(plan.recente).length,
            old: Object.keys(plan.antiga).length
        });
    }
    const blocked = backupBusy;
    if (download) download.disabled = blocked;
    if (clean) clean.disabled = blocked || state.paths.length === 0;
    if (later) later.disabled = blocked;
}

function openBackupModal(automatic) {
    if (typeof isAdminUser !== 'function' || !isAdminUser(firebase.auth().currentUser)) return;
    ensureBackupModal();
    backupState = null;
    backupBusy = false;
    backupMessage('', true);
    renderBackupModal();
    const modal = document.getElementById('backupModal');
    modal.classList.add('active');
    modal.style.display = 'flex';
    loadBackupState().then((state) => {
        if (automatic && !state.paths.length) {
            rememberBackupStamp(new Date(state.nowMs).toISOString());
            closeBackupModal();
            return;
        }
        backupState = state;
        renderBackupModal();
        if (!state.paths.length) backupMessage(getTranslation('backup_empty'), true);
    }).catch(() => {
        backupMessage(getTranslation('backup_error'), false);
    });
}

function closeBackupModal() {
    const modal = document.getElementById('backupModal');
    if (!modal) return;
    modal.classList.remove('active');
    modal.style.display = 'none';
}

function loadBackupState() {
    const nowMs = backupNowMs();
    return Promise.all([
        database.ref('towers').once('value').then((snap) => snap.val() || {}),
        database.ref('audit').once('value').then((snap) => snap.val() || {}),
        database.ref('users').once('value').then((snap) => snap.val() || {}).catch(() => ({})),
        database.ref('config/servidores').once('value').then((snap) => snap.val() || {}).catch(() => ({}))
    ]).then(([towers, audit, usuarios, servidores]) => {
        const plan = splitBackup(towers, audit, nowMs);
        const doc = backupDocument({ towers: towers, audit: audit, usuarios: usuarios, servidores: servidores }, plan, nowMs);
        return { nowMs: nowMs, plan: plan, doc: doc, paths: backupDeletePaths(plan) };
    });
}

function deleteBackupPaths(paths, onProgress) {
    const batches = [];
    for (let index = 0; index < paths.length; index += BACKUP_BATCH) {
        batches.push(paths.slice(index, index + BACKUP_BATCH));
    }
    let done = 0;
    return batches.reduce((chain, batch) => chain.then(() => {
        const updates = {};
        batch.forEach((path) => { updates[path] = null; });
        return database.ref().update(updates).then(() => {
            done += batch.length;
            if (onProgress) onProgress(done, paths.length);
        });
    }), Promise.resolve());
}

function runBackup(clean) {
    if (backupBusy || !backupState) return;
    if (typeof isAdminUser !== 'function' || !isAdminUser(firebase.auth().currentUser)) return;
    if (clean && !backupState.paths.length) return;
    backupBusy = true;
    renderBackupModal();
    const state = backupState;
    try {
        downloadBackupDocument(state.doc, backupFilename(state.nowMs));
    } catch (error) {
        backupBusy = false;
        renderBackupModal();
        backupMessage(getTranslation('backup_error'), false);
        return;
    }
    if (!clean) {
        backupBusy = false;
        renderBackupModal();
        backupMessage(getTranslation('backup_downloaded'), true);
        return;
    }
    backupMessage(getTranslation('backup_progress', { done: 0, total: state.paths.length }), true);
    deleteBackupPaths(state.paths, (done, total) => {
        backupMessage(getTranslation('backup_progress', { done: done, total: total }), true);
    }).then(() => rememberBackupStamp(new Date(state.nowMs).toISOString())).then(() => {
        backupBusy = false;
        backupMessage(getTranslation('backup_done', {
            towers: Object.keys(state.plan.arquivadas).length,
            events: Object.keys(state.plan.antiga).length
        }), true);
        state.paths = [];
        renderBackupModal();
    }).catch(() => {
        backupBusy = false;
        renderBackupModal();
        backupMessage(getTranslation('backup_error'), false);
    });
}

function maybeOfferWeeklyBackup() {
    if (typeof isAdminUser !== 'function' || !isAdminUser(firebase.auth().currentUser)) return;
    try {
        if (sessionStorage.getItem(BACKUP_SNOOZE_KEY) === '1') return;
    } catch (ignore) { /* segue */ }
    readBackupStamp().then((stamp) => {
        if (!backupIsDue(stamp, backupNowMs())) return;
        openBackupModal(true);
    }).catch(() => {});
}
