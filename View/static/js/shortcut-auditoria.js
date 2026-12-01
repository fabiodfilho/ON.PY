document.addEventListener("DOMContentLoaded", () => {
    const form = document.getElementById("execFormAuditoria");
    const apiTokenInput = document.getElementById("api_token");
    const subcontasInput = document.getElementById("subcontas");
    const toggleTokenBtn = document.getElementById("toggleToken");
    const btnRun = document.getElementById("btnRun");
    const btnRunLabel = document.getElementById("btnRunLabel");
    const btnDownloadReport = document.getElementById("btnDownloadReport");
    const btnClearLogs = document.getElementById("btnClearLogs");
    const logConsole = document.getElementById("logConsole");
    const statusBadge = document.getElementById("statusBadge");
    const progressBar = document.getElementById("progressBar");
    const progressText = document.getElementById("progressText");
    const progressTrack = progressBar?.parentElement;

    let lastReportBase64 = null;
    let lastReportFilename = "auditoria_unifacisa_multicontas.xlsx";
    let totalCourses = 0;
    let processedCourses = 0;
    let subaccountBase = 0;
    let subaccountCourses = 0;
    let abortController = null;
    let isRunning = false;
    let currentJobId = null;
    let pollTimeoutId = null;
    let cancelRequested = false;

    function resetProgress() {
        totalCourses = 0;
        processedCourses = 0;
        subaccountBase = 0;
        subaccountCourses = 0;
        progressBar.classList.remove("animate-pulse");
        progressBar.style.width = "0%";
        progressText.textContent = "Aguardando execução";
        progressTrack?.setAttribute("aria-valuenow", "0");
    }

    function updateProgress(percentage, text) {
        progressBar.classList.remove("animate-pulse");
        progressBar.style.width = `${percentage}%`;
        progressText.textContent = text;
        progressTrack?.setAttribute("aria-valuenow", String(percentage));
    }

    function setPreparingProgress() {
        progressBar.classList.add("animate-pulse");
        progressBar.style.width = "100%";
        progressText.textContent = "Preparando...";
    }

    toggleTokenBtn.addEventListener("click", () => {
        apiTokenInput.type = apiTokenInput.type === "password" ? "text" : "password";
    });

    btnClearLogs.addEventListener("click", () => {
        logConsole.innerHTML = '<p class="text-slate-500">// Console limpo.</p>';
        resetProgress();
    });

    function appendLog(message, type = "log") {
        const p = document.createElement("p");
        if (type === "error") {
            p.className = "text-rose-400 font-semibold";
        } else if (type === "success") {
            p.className = "text-sky-400 font-bold";
        } else {
            p.className = "text-emerald-400";
        }
        p.textContent = message;
        logConsole.appendChild(p);
        logConsole.scrollTop = logConsole.scrollHeight;
    }

    function setStatus(state, text) {
        const colors = {
            idle: "bg-slate-300",
            running: "bg-amber-400 animate-pulse",
            success: "bg-emerald-500",
            error: "bg-rose-500",
        };
        const textColors = {
            idle: "text-slate-400",
            running: "text-amber-600",
            success: "text-emerald-600",
            error: "text-rose-600",
        };
        statusBadge.className = `text-xs font-semibold flex items-center gap-2 ${textColors[state]}`;
        statusBadge.innerHTML = `<span class="w-2 h-2 rounded-full ${colors[state]}"></span> ${text}`;
    }

    function downloadExcel(base64Data, filename) {
        const byteCharacters = atob(base64Data);
        const byteNumbers = new Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) {
            byteNumbers[i] = byteCharacters.charCodeAt(i);
        }
        const blob = new Blob([new Uint8Array(byteNumbers)], {
            type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });

        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    }

    function processEvent(event) {
        if (event.type === "error") {
            appendLog(`[ERRO] ${event.message}`, "error");
            setStatus("error", "Falha na execução");
        } else if (event.type === "success") {
            appendLog(`[OK] ${event.message}`, "success");
            setStatus("success", "Auditoria concluída");
            updateProgress(100, "Auditoria concluída");

            if (event.report_base64) {
                lastReportBase64 = event.report_base64;
                lastReportFilename = event.filename || lastReportFilename;
                btnDownloadReport.classList.remove("hidden");
                downloadExcel(lastReportBase64, lastReportFilename);
            }
        } else {
            appendLog(event.message, "log");

            if (event.message.includes("INICIANDO AUDITORIA")) {
                subaccountBase = processedCourses;
            }

            const courseCountMatch = event.message.match(/✅ (\d+) cursos ativos encontrados/);
            if (courseCountMatch) {
                subaccountCourses = Number(courseCountMatch[1]);
                totalCourses += subaccountCourses;
                if (totalCourses > 0) {
                    updateProgress(0, `0 / ${totalCourses} cursos (0%)`);
                }
            }

            const auditMatch = event.message.match(/Auditando curso (\d+)\/(\d+)/);
            if (auditMatch && totalCourses > 0) {
                subaccountCourses = Number(auditMatch[2]);
                processedCourses = subaccountBase + Number(auditMatch[1]);
                const percentage = Math.min(100, Math.round((processedCourses / totalCourses) * 100));
                updateProgress(percentage, `${processedCourses} / ${totalCourses} cursos (${percentage}%)`);
            }

            if (event.message.includes("finalizada:")) {
                subaccountBase += subaccountCourses;
                processedCourses = subaccountBase;
                if (totalCourses > 0) {
                    const percentage = Math.min(100, Math.round((processedCourses / totalCourses) * 100));
                    updateProgress(percentage, `${processedCourses} / ${totalCourses} cursos (${percentage}%)`);
                }
            }
        }
    }

    btnDownloadReport.addEventListener("click", () => {
        if (lastReportBase64) {
            downloadExcel(lastReportBase64, lastReportFilename);
        }
    });

    btnRun.addEventListener("click", (e) => {
        if (!isRunning) return;
        e.preventDefault();
        if (cancelRequested) return;
        cancelRequested = true;
        if (currentJobId) {
            abortController?.abort();
            cancelAuditJob(currentJobId);
        }
    });

    async function cancelAuditJob(jobId) {
        try {
            const response = await fetch(`/api/shortcuts/auditoria/cancel/${jobId}`, {
                method: "POST",
                cache: "no-store",
            });
            if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || `Erro HTTP ${response.status}`);
            }
        } catch (err) {
            appendLog(`[ERRO] Não foi possível cancelar a auditoria: ${err.message}`, "error");
        }
    }

    form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (isRunning) return;

        const apiToken = apiTokenInput.value.trim();
        const subcontas = subcontasInput.value.trim();

        if (!apiToken || !subcontas) return;

        isRunning = true;
        abortController = new AbortController();
        currentJobId = null;
        cancelRequested = false;
        btnRunLabel.textContent = "Cancelar operação";
        btnRun.classList.remove("bg-brand-600", "hover:bg-brand-700");
        btnRun.classList.add("bg-rose-600", "hover:bg-rose-700");
        btnDownloadReport.classList.add("hidden");
        lastReportBase64 = null;
        logConsole.innerHTML = "";
        appendLog("Iniciando auditoria...", "log");
        resetProgress();
        setPreparingProgress();
        setStatus("running", "Executando auditoria...");

        try {
            const formData = new FormData();
            formData.append("api_token", apiToken);
            formData.append("subcontas", subcontas);

            const startResponse = await fetch("/api/shortcuts/auditoria/start", {
                method: "POST",
                headers: {
                    "Accept": "application/json",
                },
                body: formData,
                signal: abortController.signal,
                cache: "no-store",
            });

            if (!startResponse.ok) {
                const errData = await startResponse.json().catch(() => ({}));
                throw new Error(errData.error || `Erro HTTP ${startResponse.status}`);
            }

            const startData = await startResponse.json();
            currentJobId = startData.job_id;
            if (!currentJobId) {
                throw new Error("O servidor não retornou o identificador da execução.");
            }

            if (cancelRequested) {
                await cancelAuditJob(currentJobId);
                appendLog("Operação cancelada pelo usuário.", "log");
                setStatus("idle", "Operação cancelada");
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
                        `/api/shortcuts/auditoria/status/${currentJobId}?offset=${offset}`,
                        {
                            cache: "no-store",
                            signal: abortController.signal,
                        }
                    );
                    if (!statusResponse.ok) {
                        const errData = await statusResponse.json().catch(() => ({}));
                        throw new Error(errData.error || `Erro HTTP ${statusResponse.status}`);
                    }

                    const data = await statusResponse.json();
                    if (cancelRequested) break;
                    for (const event of data.events) {
                        processEvent(event);
                    }
                    offset = data.next_offset;
                    done = data.done;
                }

                if (cancelRequested) {
                    appendLog("Operação cancelada pelo usuário.", "log");
                    setStatus("idle", "Operação cancelada");
                }
            }
        } catch (err) {
            if (cancelRequested || abortController?.signal.aborted || err.name === "AbortError") {
                appendLog("Operação cancelada pelo usuário.", "log");
                setStatus("idle", "Operação cancelada");
            } else {
                appendLog(`[ERRO] ${err.message}`, "error");
                setStatus("error", "Erro na requisição");
            }
        } finally {
            if (pollTimeoutId !== null) {
                clearTimeout(pollTimeoutId);
                pollTimeoutId = null;
            }
            isRunning = false;
            abortController = null;
            currentJobId = null;
            cancelRequested = false;
            btnRunLabel.textContent = "Executar Auditoria";
            btnRun.classList.remove("bg-rose-600", "hover:bg-rose-700");
            btnRun.classList.add("bg-brand-600", "hover:bg-brand-700");
        }
    });
});