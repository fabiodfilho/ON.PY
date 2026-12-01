window.addEventListener("pageshow", () => {
    document.body.classList.remove("page-exit");
});

document.addEventListener("DOMContentLoaded", () => {
    const form = document.getElementById("execForm");
    const btnRun = document.getElementById("btnRun");
    const consoleEl = document.getElementById("logConsole");
    const statusBadge = document.getElementById("statusBadge");
    const downloadContainer = document.getElementById("downloadContainer");
    const downloadBtn = document.getElementById("downloadBtn");
    const successToast = document.getElementById("successToast");
    const apiTokenInput = document.getElementById("api_token");
    const subcontasInput = document.getElementById("subcontas");
    const btnRunLabel = btnRun.querySelector("span");
    let abortController = null;
    let currentJobId = null;
    let isRunning = false;
    let cancelRequested = false;
    let hasError = false;

    const toggleBtn = document.getElementById("toggleToken");
    if (toggleBtn) {
        toggleBtn.addEventListener("click", () => {
            apiTokenInput.type =
                apiTokenInput.type === "password" ? "text" : "password";
        });
    }

    const btnClearLogs = document.getElementById("btnClearLogs");
    if (btnClearLogs) {
        btnClearLogs.addEventListener("click", () => {
            consoleEl.innerHTML =
                '<p class="text-slate-500">// Logs limpos.</p>';
        });
    }

    btnRun.addEventListener("click", (event) => {
        if (!isRunning) return;
        event.preventDefault();
        if (cancelRequested) return;
        cancelRequested = true;
        if (currentJobId) {
            abortController?.abort();
            cancelJob(currentJobId).catch((error) => {
                addLog(`Falha ao cancelar: ${error.message}`, "error");
            });
        }
    });

    async function cancelJob(jobId) {
        const response = await fetch(`/api/shortcuts/ofertas/cancel/${jobId}`, {
            method: "POST",
            cache: "no-store",
        });
        if (!response.ok) {
            const error = await response.json().catch(() => ({}));
            throw new Error(error.error || `Erro HTTP ${response.status}`);
        }
    }

    function addLog(msg, type = "info") {
        const time = new Date().toLocaleTimeString();
        const p = document.createElement("p");
        const timeSpan = document.createElement("span");

        if (type === "error") p.className = "text-rose-400 font-semibold";
        else if (type === "success") p.className = "text-emerald-300 font-bold";
        else if (type === "warning") p.className = "text-amber-300 font-semibold";
        else p.className = "text-slate-300";

        timeSpan.className = "text-slate-500";
        timeSpan.textContent = `[${time}] `;
        p.append(timeSpan, document.createTextNode(msg));
        consoleEl.appendChild(p);
        consoleEl.scrollTop = consoleEl.scrollHeight;
    }

    function validarFormulario(token, subcontasRaw) {
        const erros = [];

        if (!token || token.trim().length === 0) {
            erros.push("O Token de API do Canvas é obrigatório.");
        } else if (token.trim().length < 10) {
            erros.push("O Token informado é curto demais para ser um token válido.");
        }

        if (!subcontasRaw || subcontasRaw.trim().length === 0) {
            erros.push("Informe ao menos um ID de subconta.");
            return { valido: false, erros, subcontasLimpas: [] };
        }

        const itens = subcontasRaw
            .split(/[\n\r,\s]+/)
            .map((item) => item.trim())
            .filter(Boolean);

        if (itens.length === 0) {
            erros.push("Nenhum ID de subconta foi identificado no texto.");
            return { valido: false, erros, subcontasLimpas: [] };
        }

        const invalidos = [];
        const validos = [];

        itens.forEach((item) => {
            if (/^\d+$/.test(item)) validos.push(item);
            else invalidos.push(item);
        });

        if (invalidos.length > 0) {
            const listaInvalidos = invalidos
                .map((item) => `"${item}"`)
                .join(", ");
            erros.push(
                `IDs de subconta inválidos identificados: ${listaInvalidos}. ` +
                "Os IDs devem conter estritamente números inteiros."
            );
        }

        return {
            valido: erros.length === 0,
            erros,
            subcontasLimpas: validos,
        };
    }

    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (isRunning) return;

        const token = apiTokenInput.value.trim();
        const validacao = validarFormulario(token, subcontasInput.value);

        if (!validacao.valido) {
            consoleEl.innerHTML = "";
            statusBadge.innerHTML =
                '<span class="w-2 h-2 rounded-full bg-rose-500"></span> Dados Inválidos';
            addLog("Erro de validação nos dados inseridos:", "error");
            validacao.erros.forEach((erro) => addLog(`• ${erro}`, "error"));
            return;
        }

        isRunning = true;
        abortController = new AbortController();
        currentJobId = null;
        cancelRequested = false;
        hasError = false;
        btnRunLabel.textContent = "Cancelar operação";
        btnRun.classList.remove("bg-brand-600", "hover:bg-brand-700");
        btnRun.classList.add("bg-rose-600", "hover:bg-rose-700");
        if (downloadContainer) downloadContainer.classList.add("hidden");
        if (successToast) successToast.classList.add("hidden");

        statusBadge.innerHTML =
            '<span class="w-2 h-2 rounded-full bg-amber-500 animate-ping"></span> Processando...';
        consoleEl.innerHTML = "";
        addLog(
            `Iniciando extração para ${validacao.subcontasLimpas.length} ` +
            "subconta(s) válida(s)..."
        );

        const formData = new FormData();
        formData.append("api_token", token);
        formData.append("subcontas", validacao.subcontasLimpas.join(","));

        try {
            const startResponse = await fetch("/api/shortcuts/ofertas/start", {
                method: "POST",
                body: formData,
                cache: "no-store",
                signal: abortController.signal,
            });

            if (!startResponse.ok) {
                const error = await startResponse.json().catch(() => ({}));
                addLog(error.error || `Erro HTTP ${startResponse.status}`, "error");
                statusBadge.innerHTML =
                    '<span class="w-2 h-2 rounded-full bg-rose-500"></span> Erro';
                return;
            }

            const startData = await startResponse.json();
            if (!startData.job_id) {
                throw new Error("O servidor não retornou o identificador da execução.");
            }
            currentJobId = startData.job_id;

            if (cancelRequested) {
                await cancelJob(currentJobId);
                addLog("Operação cancelada pelo usuário.");
                statusBadge.innerHTML =
                    '<span class="w-2 h-2 rounded-full bg-slate-500"></span> Cancelado';
            } else {
                let offset = 0;
                let done = false;
                while (!done && !cancelRequested) {
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    if (cancelRequested) break;

                    const statusResponse = await fetch(
                        `/api/shortcuts/ofertas/status/${currentJobId}?offset=${offset}`,
                        {
                            cache: "no-store",
                            signal: abortController.signal,
                        }
                    );
                    if (!statusResponse.ok) {
                        const error = await statusResponse.json().catch(() => ({}));
                        throw new Error(error.error || `Erro HTTP ${statusResponse.status}`);
                    }

                    const statusData = await statusResponse.json();
                    if (cancelRequested) break;
                    statusData.events.forEach(processLogLine);
                    offset = statusData.next_offset;
                    done = statusData.done;
                }

                if (cancelRequested) {
                    addLog("Operação cancelada pelo usuário.");
                    statusBadge.innerHTML =
                        '<span class="w-2 h-2 rounded-full bg-slate-500"></span> Cancelado';
                } else if (hasError) {
                    statusBadge.innerHTML =
                        '<span class="w-2 h-2 rounded-full bg-rose-500"></span> Erro';
                } else {
                    statusBadge.innerHTML =
                        '<span class="w-2 h-2 rounded-full bg-emerald-500"></span> Concluído';
                }
            }
        } catch (error) {
            if (cancelRequested || abortController?.signal.aborted || error.name === "AbortError") {
                addLog("Operação cancelada pelo usuário.");
                statusBadge.innerHTML =
                    '<span class="w-2 h-2 rounded-full bg-slate-500"></span> Cancelado';
            } else {
                addLog(`Falha na comunicação: ${error.message}`, "error");
                statusBadge.innerHTML =
                    '<span class="w-2 h-2 rounded-full bg-rose-500"></span> Erro';
            }
        } finally {
            isRunning = false;
            abortController = null;
            currentJobId = null;
            cancelRequested = false;
            btnRunLabel.textContent = "Iniciar Processo";
            btnRun.classList.remove("bg-rose-600", "hover:bg-rose-700");
            btnRun.classList.add("bg-brand-600", "hover:bg-brand-700");
        }
    });

    function processLogLine(line) {
        if (line.startsWith("LOG:")) {
            addLog(line.replace("LOG:", ""), "info");
        } else if (line.startsWith("SUCCESS:")) {
            addLog(line.replace("SUCCESS:", ""), "success");
        } else if (line.startsWith("ERROR:")) {
            hasError = true;
            addLog(line.replace("ERROR:", ""), "error");
        } else if (line.startsWith("REPORT:")) {
            const reportData = line.replace("REPORT:", "").trim();
            const binary = atob(reportData);
            const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
            const reportBlob = new Blob([bytes], {
                type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            });
            const downloadUrl = URL.createObjectURL(reportBlob);
            if (downloadBtn) {
                downloadBtn.href = downloadUrl;
                downloadBtn.download = "ofertas_canvas.xlsx";
            }
            if (downloadContainer) {
                downloadContainer.classList.remove("hidden");
            }

            window.location.href = downloadUrl;

            if (successToast) {
                successToast.classList.remove("hidden");
            }
        }
    }

    document.body.classList.remove("page-exit");
    document.querySelectorAll('a[href^="/"]').forEach((anchor) => {
        anchor.addEventListener("click", function (event) {
            const targetUrl = this.getAttribute("href");
            if (!targetUrl || targetUrl === "#" || this.target === "_blank") {
                return;
            }
            event.preventDefault();
            document.body.classList.add("page-exit");
            setTimeout(() => {
                window.location.href = targetUrl;
            }, 200);
        });
    });
});