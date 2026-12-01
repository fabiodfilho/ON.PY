import json
import logging
import re
import threading
import time
import uuid

from flask import (
    Blueprint,
    Response,
    jsonify,
    render_template,
    request,
    stream_with_context,
)

from Model.ofertas_engine import executar_extracao_ofertas
from Model.services.canvas_periodos_service import CanvasPeriodosService
from Model.services.canvas_inativar_service import CanvasInativarService
from Model.services.canvas_auditoria_service import CanvasAuditoriaService

shortcut_periodos_bp = Blueprint("shortcut_periodos", __name__)
shortcut_inativar_bp = Blueprint("shortcut_inativar", __name__)
shortcut_auditoria_bp = Blueprint("shortcut_auditoria", __name__)

AUDITORIA_JOBS = {}
AUDITORIA_JOBS_LOCK = threading.Lock()

STREAM_HEADERS = {
    "X-Accel-Buffering": "no",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
}

@shortcut_periodos_bp.route("/shortcuts/periodos", methods=["GET"])
def render_periodos_view():
    """Renderiza a view principal do atalho de períodos."""
    return render_template("shortcut-periodos.html")


@shortcut_periodos_bp.route("/api/shortcuts/periodos/execute", methods=["POST"])
def execute_periodos_update():
    """Processa a atualização em lote dos períodos com streaming em tempo real."""
    payload = request.get_json() or {}

    api_token = payload.get("api_token", "").strip()
    term_id = payload.get("term_id", "").strip()
    alvos = payload.get("alvos", "").strip()
    target_type = payload.get("target_type", "subaccounts").strip()
    start_at = payload.get("start_at")
    end_at = payload.get("end_at")

    if not api_token or not term_id or not alvos:
        return jsonify({"error": "Preencha todos os campos obrigatórios."}), 400

    service = CanvasPeriodosService(api_token=api_token)

    stream_generator = service.atualizar_periodos_em_lote_stream(
        term_id=term_id,
        alvos_raw=alvos,
        target_type=target_type,
        start_at=start_at,
        end_at=end_at,
    )

    return Response(
        stream_with_context(stream_generator),
        mimetype="text/event-stream",
        headers=STREAM_HEADERS,
    )


def init_routes(app):
    @app.route("/")
    def home():
        return render_template("home.html")

    @app.route("/sispy")
    def sispy_page():
        return render_template("index.old.html")


def init_ofertas_routes(app):
    @app.route("/shortcuts/ofertas")
    def page_shortcut_ofertas():
        return render_template("shortcut-ofertas.html")

    @app.route("/api/shortcuts/ofertas/executar", methods=["POST"])
    def api_executar_ofertas():
        api_token = request.form.get("api_token", "").strip()
        subcontas_raw = request.form.get("subcontas", "").strip()

        if not api_token:
            return Response(
                "ERROR: O Token de API do Canvas é obrigatório.\n",
                mimetype="text/plain",
            )

        subcontas_ids = [
            subconta.strip()
            for subconta in re.split(r"[,\n\r]+", subcontas_raw)
            if subconta.strip()
        ]
        if not subcontas_ids:
            return Response(
                "ERROR: Nenhuma subconta válida informada.\n",
                mimetype="text/plain",
            )

        logs = executar_extracao_ofertas(
            api_token,
            subcontas_ids,
        )
        return Response(
            stream_with_context(logs),
            mimetype="text/event-stream",
            headers=STREAM_HEADERS,
        )


@shortcut_inativar_bp.route("/shortcuts/inativar", methods=["GET"])
def render_inativar_view():
    """Renderiza a view principal do atalho de inativação."""
    return render_template("shortcut-inativar.html")


@shortcut_inativar_bp.route("/api/shortcuts/inativar/execute", methods=["POST"])
def execute_inativar_update():
    """Processa a inativação e despublicação com streaming NDJSON."""
    payload = request.get_json() or {}

    api_token = payload.get("api_token", "").strip()
    alvos = payload.get("alvos", "").strip()

    if not api_token or not alvos:
        return jsonify({"error": "Preencha todos os campos obrigatórios."}), 400

    service = CanvasInativarService(api_token=api_token)
    stream_generator = service.inativar_e_despublicar_stream(alvos_raw=alvos)

    return Response(
        stream_with_context(stream_generator),
        mimetype="text/event-stream",
        headers=STREAM_HEADERS,
    )

@shortcut_auditoria_bp.route("/auditoria", methods=["GET"])
def render_auditoria_view():
    return render_template("auditoria.html")


def _run_auditoria_job(job_id: str, api_token: str, subcontas: str):
    try:
        service = CanvasAuditoriaService(api_token=api_token)
        for emitted_event in service.auditar_cursos_stream(subcontas_raw=subcontas):
            with AUDITORIA_JOBS_LOCK:
                job = AUDITORIA_JOBS.get(job_id)
                if job is None or job["cancelled"]:
                    break

            event_text = emitted_event.strip()
            if event_text.startswith("data:"):
                event_text = event_text[len("data:"):].strip()
            event = json.loads(event_text)

            with AUDITORIA_JOBS_LOCK:
                job = AUDITORIA_JOBS.get(job_id)
                if job is None or job["cancelled"]:
                    break
                job["events"].append(event)
    except Exception:
        logging.getLogger(__name__).exception(
            "Falha ao executar job de auditoria %s", job_id
        )
        with AUDITORIA_JOBS_LOCK:
            job = AUDITORIA_JOBS.get(job_id)
            if job is not None:
                job["events"].append(
                    {
                        "type": "error",
                        "message": "Erro inesperado durante a auditoria.",
                    }
                )
    finally:
        with AUDITORIA_JOBS_LOCK:
            job = AUDITORIA_JOBS.get(job_id)
            if job is not None:
                job["done"] = True
                job["completed_at"] = time.time()


@shortcut_auditoria_bp.route("/api/shortcuts/auditoria/start", methods=["POST"])
def start_auditoria():
    api_token = request.form.get("api_token", "").strip()
    subcontas = request.form.get("subcontas", "").strip()

    if not api_token or not subcontas:
        return jsonify({"error": "Informe o Token de API e pelo menos uma subconta."}), 400

    now = time.time()
    with AUDITORIA_JOBS_LOCK:
        expired_job_ids = [
            job_id
            for job_id, job in AUDITORIA_JOBS.items()
            if job["done"]
            and now - job.get("completed_at", job["created_at"]) > 1800
        ]
        for job_id in expired_job_ids:
            del AUDITORIA_JOBS[job_id]

        job_id = str(uuid.uuid4())
        AUDITORIA_JOBS[job_id] = {
            "events": [],
            "done": False,
            "cancelled": False,
            "created_at": now,
        }

    worker = threading.Thread(
        target=_run_auditoria_job,
        args=(job_id, api_token, subcontas),
        daemon=True,
    )
    worker.start()

    response = jsonify({"job_id": job_id})
    response.status_code = 202
    response.headers["Cache-Control"] = "no-store"
    return response


@shortcut_auditoria_bp.route(
    "/api/shortcuts/auditoria/status/<job_id>", methods=["GET"]
)
def auditoria_status(job_id: str):
    offset = max(0, request.args.get("offset", 0, type=int))
    with AUDITORIA_JOBS_LOCK:
        job = AUDITORIA_JOBS.get(job_id)
        if job is None:
            payload = {"error": "Execução não encontrada ou expirada."}
            status_code = 404
        else:
            payload = {
                "events": job["events"][offset:],
                "next_offset": len(job["events"]),
                "done": job["done"],
            }
            status_code = 200

    response = jsonify(payload)
    response.status_code = status_code
    response.headers["Cache-Control"] = "no-store, no-cache"
    return response


@shortcut_auditoria_bp.route(
    "/api/shortcuts/auditoria/cancel/<job_id>", methods=["POST"]
)
def cancel_auditoria(job_id: str):
    with AUDITORIA_JOBS_LOCK:
        job = AUDITORIA_JOBS.get(job_id)
        if job is None:
            response = jsonify({"error": "Execução não encontrada ou expirada."})
            response.status_code = 404
        else:
            job["cancelled"] = True
            job["done"] = True
            job.setdefault("completed_at", time.time())
            response = jsonify({"ok": True})
        response.headers["Cache-Control"] = "no-store"
        return response