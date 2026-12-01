import json
import logging
import re
import threading
import time
import uuid

from flask import (
    Blueprint,
    jsonify,
    render_template,
    request,
)

from Model.ofertas_engine import executar_extracao_ofertas
from Model.services.canvas_periodos_service import CanvasPeriodosService
from Model.services.canvas_inativar_service import CanvasInativarService
from Model.services.canvas_auditoria_service import CanvasAuditoriaService

shortcut_periodos_bp = Blueprint("shortcut_periodos", __name__)
shortcut_inativar_bp = Blueprint("shortcut_inativar", __name__)
shortcut_auditoria_bp = Blueprint("shortcut_auditoria", __name__)

SHORTCUT_JOBS = {}
SHORTCUT_JOBS_LOCK = threading.Lock()


def _parse_json_stream_item(item):
    if isinstance(item, bytes):
        item = item.decode("utf-8")
    item = item.strip()
    if item.startswith("data:"):
        item = item[len("data:"):].strip()
    return json.loads(item)


def _parse_text_stream_item(item):
    if isinstance(item, bytes):
        item = item.decode("utf-8")
    return item.rstrip("\r\n")


def _run_shortcut_job(job_id, stream_factory, event_parser, error_event):
    try:
        for item in stream_factory():
            with SHORTCUT_JOBS_LOCK:
                job = SHORTCUT_JOBS.get(job_id)
                if job is None or job["cancelled"]:
                    break

            event = event_parser(item)
            with SHORTCUT_JOBS_LOCK:
                job = SHORTCUT_JOBS.get(job_id)
                if job is None or job["cancelled"]:
                    break
                job["events"].append(event)
    except Exception:
        logging.getLogger(__name__).exception(
            "Falha ao executar job de shortcut %s", job_id
        )
        with SHORTCUT_JOBS_LOCK:
            job = SHORTCUT_JOBS.get(job_id)
            if job is not None:
                job["events"].append(error_event)
    finally:
        with SHORTCUT_JOBS_LOCK:
            job = SHORTCUT_JOBS.get(job_id)
            if job is not None:
                job["done"] = True
                job["completed_at"] = time.time()


def _start_shortcut_job(stream_factory, event_parser, error_event):
    now = time.time()
    with SHORTCUT_JOBS_LOCK:
        expired_job_ids = [
            job_id
            for job_id, job in SHORTCUT_JOBS.items()
            if job["done"]
            and now - job.get("completed_at", job["created_at"]) > 1800
        ]
        for job_id in expired_job_ids:
            del SHORTCUT_JOBS[job_id]

        job_id = str(uuid.uuid4())
        SHORTCUT_JOBS[job_id] = {
            "events": [],
            "done": False,
            "cancelled": False,
            "created_at": now,
        }

    worker = threading.Thread(
        target=_run_shortcut_job,
        args=(job_id, stream_factory, event_parser, error_event),
        daemon=True,
    )
    worker.start()

    response = jsonify({"job_id": job_id})
    response.status_code = 202
    response.headers["Cache-Control"] = "no-store"
    return response


def _shortcut_job_status(job_id):
    offset = max(0, request.args.get("offset", 0, type=int))
    with SHORTCUT_JOBS_LOCK:
        job = SHORTCUT_JOBS.get(job_id)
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


def _cancel_shortcut_job(job_id):
    with SHORTCUT_JOBS_LOCK:
        job = SHORTCUT_JOBS.get(job_id)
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

@shortcut_periodos_bp.route("/shortcuts/periodos", methods=["GET"])
def render_periodos_view():
    """Renderiza a view principal do atalho de períodos."""
    return render_template("shortcut-periodos.html")


@shortcut_periodos_bp.route("/api/shortcuts/periodos/start", methods=["POST"])
def start_periodos_update():
    payload = request.get_json(silent=True) or {}

    api_token = (payload.get("api_token") or "").strip()
    term_id = (payload.get("term_id") or "").strip()
    alvos = (payload.get("alvos") or "").strip()
    target_type = (payload.get("target_type") or "subaccounts").strip()
    start_at = payload.get("start_at")
    end_at = payload.get("end_at")

    if not api_token or not term_id or not alvos:
        return jsonify({"error": "Preencha todos os campos obrigatórios."}), 400

    def stream_factory():
        service = CanvasPeriodosService(api_token=api_token)
        return service.atualizar_periodos_em_lote_stream(
            term_id=term_id,
            alvos_raw=alvos,
            target_type=target_type,
            start_at=start_at,
            end_at=end_at,
        )

    return _start_shortcut_job(
        stream_factory,
        _parse_json_stream_item,
        {"type": "error", "message": "Erro inesperado durante a atualização."},
    )


@shortcut_periodos_bp.route("/api/shortcuts/periodos/status/<job_id>", methods=["GET"])
def periodos_status(job_id: str):
    return _shortcut_job_status(job_id)


@shortcut_periodos_bp.route("/api/shortcuts/periodos/cancel/<job_id>", methods=["POST"])
def cancel_periodos(job_id: str):
    return _cancel_shortcut_job(job_id)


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

    @app.route("/api/shortcuts/ofertas/start", methods=["POST"])
    def api_iniciar_ofertas():
        api_token = request.form.get("api_token", "").strip()
        subcontas_raw = request.form.get("subcontas", "").strip()

        if not api_token:
            return jsonify({"error": "O Token de API do Canvas é obrigatório."}), 400

        subcontas_ids = [
            subconta.strip()
            for subconta in re.split(r"[,\n\r]+", subcontas_raw)
            if subconta.strip()
        ]
        if not subcontas_ids:
            return jsonify({"error": "Nenhuma subconta válida informada."}), 400

        def stream_factory():
            return executar_extracao_ofertas(api_token, subcontas_ids)

        return _start_shortcut_job(
            stream_factory,
            _parse_text_stream_item,
            "ERROR: Erro inesperado ao gerar o relatório.",
        )

    @app.route("/api/shortcuts/ofertas/status/<job_id>", methods=["GET"])
    def api_status_ofertas(job_id: str):
        return _shortcut_job_status(job_id)

    @app.route("/api/shortcuts/ofertas/cancel/<job_id>", methods=["POST"])
    def api_cancelar_ofertas(job_id: str):
        return _cancel_shortcut_job(job_id)


@shortcut_inativar_bp.route("/shortcuts/inativar", methods=["GET"])
def render_inativar_view():
    """Renderiza a view principal do atalho de inativação."""
    return render_template("shortcut-inativar.html")


@shortcut_inativar_bp.route("/api/shortcuts/inativar/start", methods=["POST"])
def start_inativar_update():
    payload = request.get_json(silent=True) or {}

    api_token = (payload.get("api_token") or "").strip()
    alvos = (payload.get("alvos") or "").strip()

    if not api_token or not alvos:
        return jsonify({"error": "Preencha todos os campos obrigatórios."}), 400

    def stream_factory():
        service = CanvasInativarService(api_token=api_token)
        return service.inativar_e_despublicar_stream(alvos_raw=alvos)

    return _start_shortcut_job(
        stream_factory,
        _parse_json_stream_item,
        {"type": "error", "message": "Erro inesperado durante a execução."},
    )


@shortcut_inativar_bp.route("/api/shortcuts/inativar/status/<job_id>", methods=["GET"])
def inativar_status(job_id: str):
    return _shortcut_job_status(job_id)


@shortcut_inativar_bp.route("/api/shortcuts/inativar/cancel/<job_id>", methods=["POST"])
def cancel_inativar(job_id: str):
    return _cancel_shortcut_job(job_id)

@shortcut_auditoria_bp.route("/auditoria", methods=["GET"])
def render_auditoria_view():
    return render_template("auditoria.html")


@shortcut_auditoria_bp.route("/api/shortcuts/auditoria/start", methods=["POST"])
def start_auditoria():
    api_token = request.form.get("api_token", "").strip()
    subcontas = request.form.get("subcontas", "").strip()

    if not api_token or not subcontas:
        return jsonify({"error": "Informe o Token de API e pelo menos uma subconta."}), 400

    def stream_factory():
        service = CanvasAuditoriaService(api_token=api_token)
        return service.auditar_cursos_stream(subcontas_raw=subcontas)

    return _start_shortcut_job(
        stream_factory,
        _parse_json_stream_item,
        {"type": "error", "message": "Erro inesperado durante a auditoria."},
    )


@shortcut_auditoria_bp.route("/api/shortcuts/auditoria/status/<job_id>", methods=["GET"])
def auditoria_status(job_id: str):
    return _shortcut_job_status(job_id)


@shortcut_auditoria_bp.route("/api/shortcuts/auditoria/cancel/<job_id>", methods=["POST"])
def cancel_auditoria(job_id: str):
    return _cancel_shortcut_job(job_id)