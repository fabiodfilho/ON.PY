document.addEventListener('DOMContentLoaded', () => {
    const execForm = document.getElementById('execFormInativar');
    const toggleTokenBtn = document.getElementById('toggleToken');
    const apiTokenInput = document.getElementById('api_token');
    const logConsole = document.getElementById('logConsole');
    const btnClearLogs = document.getElementById('btnClearLogs');
    const btnRun = document.getElementById('btnRun');
    const btnRunLabel = document.getElementById('btnRunLabel');
    const statusBadge = document.getElementById('statusBadge');
    const progressBar = document.getElementById('progressBar');
    const progressText = document.getElementById('progressText');
    const progressTrack = progressBar?.parentElement;
    let totalCourses = 0;
    let processedCourses = 0;
    let abortController = null;
    let isRunning = false;
    let currentJobId = null;
    let cancelRequested = false;
    let pollTimeoutId = null;
    let hasError = false;
    let receivedDone = false;

    function resetProgress() {
        totalCourses = 0;
        processedCourses = 0;
        progressBar.classList.remove('animate-pulse');
        progressBar.style.width = '0%';
        progressText.textContent = 'Aguardando execução';
        progressTrack?.setAttribute('aria-valuenow', '0');
    }

    function setPreparingProgress() {
        progressBar.classList.add('animate-pulse');
        progressBar.style.width = '100%';
        progressText.textContent = 'Preparando...';
    }

    function updateProgress() {
        if (totalCourses <= 0) {
            setPreparingProgress();
            return;
        }
        const percentage = Math.min(100, Math.round((processedCourses / totalCourses) * 100));
        progressBar.classList.remove('animate-pulse');
        progressBar.style.width = `${percentage}%`;
        progressText.textContent = `${processedCourses} / ${totalCourses} cursos (${percentage}%)`;
        progressTrack?.setAttribute('aria-valuenow', String(percentage));
    }

    toggleTokenBtn?.addEventListener('click', () => {
        const type = apiTokenInput.getAttribute('type') === 'password' ? 'text' : 'password';
        apiTokenInput.setAttribute('type', type);
    });

    btnClearLogs?.addEventListener('click', () => {
        logConsole.innerHTML = '<p class="text-slate-500">// Console de logs limpo.</p>';
        resetProgress();
    });

    function appendLog(msg, type = 'info') {
        const p = document.createElement('p');
        if (type === 'error') p.className = 'text-rose-400 font-semibold';
        else if (type === 'success') p.className = 'text-emerald-400 font-bold';
        else p.className = 'text-slate-300';
        
        p.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
        logConsole.appendChild(p);
        logConsole.scrollTop = logConsole.scrollHeight;
    }

    function setStatus(text, colorClass) {
        statusBadge.innerHTML = `<span class="w-2 h-2 rounded-full ${colorClass}"></span> ${text}`;
    }

    function processEvent(item) {
        if (item.type === 'error') {
            hasError = true;
            appendLog(item.message, 'error');
        } else if (item.type === 'done') {
            receivedDone = true;
            processedCourses = totalCourses;
            updateProgress();
        } else {
            appendLog(item.message, item.type);

            const courseCountMatch = item.message.match(/Iniciando processo para (\d+) curso\(s\)\./);
            if (courseCountMatch) {
                totalCourses = Number(courseCountMatch[1]);
                updateProgress();
            }

            const courseFinishedMatch = item.message.match(/Curso (\d+) despublicado com sucesso!/);
            if (courseFinishedMatch) {
                processedCourses += 1;
                updateProgress();
            }
        }
    }

    btnRun?.addEventListener('click', (e) => {
        if (!isRunning) return;
        e.preventDefault();
        if (cancelRequested) return;
        cancelRequested = true;
        if (currentJobId) {
            abortController?.abort();
            cancelJob(currentJobId).catch((err) => {
                appendLog(`Falha ao cancelar: ${err.message}`, 'error');
            });
        }
    });

    async function cancelJob(jobId) {
        const response = await fetch(`/api/shortcuts/inativar/cancel/${jobId}`, {
            method: 'POST',
            cache: 'no-store'
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || `Erro HTTP ${response.status}`);
        }
    }

    execForm?.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (isRunning) return;

        const formData = new FormData(execForm);
        const data = Object.fromEntries(formData.entries());

        logConsole.innerHTML = '';
        isRunning = true;
        abortController = new AbortController();
        currentJobId = null;
        cancelRequested = false;
        hasError = false;
        receivedDone = false;
        btnRunLabel.textContent = 'Cancelar operação';
        btnRun.classList.remove('bg-rose-600', 'hover:bg-rose-700');
        btnRun.classList.add('bg-slate-600', 'hover:bg-slate-700');
        resetProgress();
        setPreparingProgress();
        setStatus('Inativando e despublicando...', 'bg-amber-400 animate-pulse');
        appendLog('Iniciando comunicação com a API do Canvas...');

        try {
            const startResponse = await fetch('/api/shortcuts/inativar/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(data),
                signal: abortController.signal,
                cache: 'no-store'
            });

            if (!startResponse.ok) {
                const errJson = await startResponse.json().catch(() => ({}));
                throw new Error(errJson.error || `Erro HTTP ${startResponse.status}`);
            }

            const startData = await startResponse.json();
            currentJobId = startData.job_id;
            if (!currentJobId) {
                throw new Error('O servidor não retornou o identificador da execução.');
            }

            if (cancelRequested) {
                await cancelJob(currentJobId);
                appendLog('Operação cancelada pelo usuário.');
                setStatus('Operação cancelada', 'bg-slate-500');
            } else {
                let offset = 0;
                let done = false;
                while (!done && !cancelRequested) {
                    await new Promise((resolve) => {
                        pollTimeoutId = setTimeout(() => {
                            pollTimeoutId = null;
                            resolve();
                        }, 1000);
                    });
                    if (cancelRequested) break;

                    const statusResponse = await fetch(
                        `/api/shortcuts/inativar/status/${currentJobId}?offset=${offset}`,
                        {
                            cache: 'no-store',
                            signal: abortController.signal
                        }
                    );
                    if (!statusResponse.ok) {
                        const error = await statusResponse.json().catch(() => ({}));
                        throw new Error(error.error || `Erro HTTP ${statusResponse.status}`);
                    }

                    const statusData = await statusResponse.json();
                    if (cancelRequested) break;
                    statusData.events.forEach(processEvent);
                    offset = statusData.next_offset;
                    done = statusData.done;
                }

                if (cancelRequested) {
                    appendLog('Operação cancelada pelo usuário.');
                    setStatus('Operação cancelada', 'bg-slate-500');
                } else if (!receivedDone || hasError) {
                    setStatus('Erro na execução', 'bg-rose-500');
                    appendLog(
                        !receivedDone
                            ? 'A execução foi interrompida antes da conclusão.'
                            : 'Processo finalizado com erros.',
                        'error'
                    );
                } else {
                    setStatus('Concluído!', 'bg-emerald-500');
                    appendLog('Processo finalizado com sucesso.', 'success');
                }
            }

        } catch (err) {
            if (cancelRequested || abortController?.signal.aborted || err.name === 'AbortError') {
                appendLog('Operação cancelada pelo usuário.', 'info');
                setStatus('Operação cancelada', 'bg-slate-500');
            } else {
                appendLog(`FALHA: ${err.message}`, 'error');
                setStatus('Erro na execução', 'bg-rose-500');
            }
        } finally {
            if (pollTimeoutId !== null) clearTimeout(pollTimeoutId);
            pollTimeoutId = null;
            isRunning = false;
            abortController = null;
            currentJobId = null;
            btnRunLabel.textContent = 'Inativar & Despublicar';
            btnRun.classList.remove('bg-slate-600', 'hover:bg-slate-700');
            btnRun.classList.add('bg-rose-600', 'hover:bg-rose-700');
        }
    });
});