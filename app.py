"""
Knowledge Graph Builder Swarm — Flask application.
"""
from __future__ import annotations

import os
import sqlite3
from functools import wraps

from docx import Document
from flask import Flask, jsonify, redirect, render_template, request, session, url_for
from werkzeug.security import check_password_hash, generate_password_hash

import pipeline
import qa_engine

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATABASE = os.path.join(BASE_DIR, "database.db")

app = Flask(__name__)
app.secret_key = os.environ.get("FLASK_SECRET_KEY", "kg-swarm-dev-key-change-in-production")

# Per-user last run (graph, metrics, logs) for graph/logs pages
_user_store: dict[str, dict] = {}


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DATABASE)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    conn = get_db()
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL
        )
        """
    )
    conn.commit()
    conn.close()


def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("user"):
            return redirect(url_for("login"))
        return f(*args, **kwargs)

    return decorated


@app.route("/", methods=["GET", "POST"])
def login():
    if session.get("user"):
        return redirect(url_for("dashboard"))
    err = None
    if request.method == "POST":
        username = (request.form.get("username") or "").strip()
        password = request.form.get("password") or ""
        if not username or not password:
            err = "Username and password are required."
        else:
            conn = get_db()
            row = conn.execute(
                "SELECT id, username, password FROM users WHERE username = ?",
                (username,),
            ).fetchone()
            conn.close()
            if row and check_password_hash(row["password"], password):
                session["user"] = row["username"]
                return redirect(url_for("dashboard"))
            err = "Invalid username or password."
    return render_template("login.html", error=err)


@app.route("/signup", methods=["GET", "POST"])
def signup():
    if session.get("user"):
        return redirect(url_for("dashboard"))
    err = None
    if request.method == "POST":
        username = (request.form.get("username") or "").strip()
        password = request.form.get("password") or ""
        if len(username) < 2:
            err = "Username must be at least 2 characters."
        elif len(password) < 4:
            err = "Password must be at least 4 characters."
        else:
            h = generate_password_hash(password)
            conn = get_db()
            try:
                conn.execute(
                    "INSERT INTO users (username, password) VALUES (?, ?)",
                    (username, h),
                )
                conn.commit()
                conn.close()
                session["user"] = username
                return redirect(url_for("dashboard"))
            except sqlite3.IntegrityError:
                conn.close()
                err = "Username already exists."
    return render_template("signup.html", error=err)


@app.route("/logout")
def logout():
    session.clear()
    return redirect(url_for("login"))


@app.route("/dashboard")
@login_required
def dashboard():
    return render_template("dashboard.html", username=session["user"])


@app.route("/graph")
@login_required
def graph_page():
    return render_template("graph.html", username=session["user"])


@app.route("/logs")
@login_required
def logs_page():
    return render_template("logs.html", username=session["user"])


def _store_for_user() -> dict:
    u = session["user"]
    if u not in _user_store:
        _user_store[u] = {
            "with_agents": None,
            "without_agents": None,
            "logs": [],
            "last_summary": "",
        }
    return _user_store[u]


@app.route("/api/process", methods=["POST"])
@login_required
def api_process():
    data = request.get_json(silent=True) or {}
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"ok": False, "error": "No text provided."}), 400

    try:
        result = pipeline.run_both(text)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

    ex = result["extraction"]
    n_ent = len(ex.get("entities") or [])
    n_rel = len(ex.get("relations") or [])
    summary = f"Extracted {n_ent} entities and {n_rel} relationships."

    st = _store_for_user()
    st["with_agents"] = result["with_agents"]
    st["without_agents"] = result["without_agents"]
    st["logs"] = result.get("logs") or []
    st["last_summary"] = summary

    return jsonify(
        {
            "ok": True,
            "summary": summary,
            "with_agents": result["with_agents"],
            "without_agents": result["without_agents"],
            "extraction": {"entity_count": n_ent, "relation_count": n_rel},
        }
    )


@app.route("/api/upload", methods=["POST"])
@login_required
def api_upload():
    f = request.files.get("file")
    if not f or not f.filename:
        return jsonify({"ok": False, "error": "No file uploaded."}), 400

    name = f.filename.lower()
    raw = f.read()

    try:
        if name.endswith(".txt"):
            text = raw.decode("utf-8", errors="replace")
        elif name.endswith(".docx"):
            path = os.path.join(BASE_DIR, "_upload_tmp.docx")
            with open(path, "wb") as out:
                out.write(raw)
            doc = Document(path)
            text = "\n".join(p.text for p in doc.paragraphs if p.text.strip())
            try:
                os.remove(path)
            except OSError:
                pass
        else:
            return jsonify({"ok": False, "error": "Only .txt and .docx are supported."}), 400
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

    text = (text or "").strip()
    if not text:
        return jsonify({"ok": False, "error": "File is empty."}), 400

    try:
        result = pipeline.run_both(text)
    except Exception as e:
        return jsonify({"ok": False, "error": str(e)}), 500

    ex = result["extraction"]
    n_ent = len(ex.get("entities") or [])
    n_rel = len(ex.get("relations") or [])
    summary = f"Extracted {n_ent} entities and {n_rel} relationships."

    st = _store_for_user()
    st["with_agents"] = result["with_agents"]
    st["without_agents"] = result["without_agents"]
    st["logs"] = result.get("logs") or []
    st["last_summary"] = summary

    return jsonify(
        {
            "ok": True,
            "text": text,
            "summary": summary,
            "with_agents": result["with_agents"],
            "without_agents": result["without_agents"],
            "extraction": {"entity_count": n_ent, "relation_count": n_rel},
        }
    )


@app.route("/api/last", methods=["GET"])
@login_required
def api_last():
    st = _store_for_user()
    return jsonify(
        {
            "ok": True,
            "with_agents": st.get("with_agents"),
            "without_agents": st.get("without_agents"),
            "logs": st.get("logs") or [],
            "summary": st.get("last_summary") or "",
        }
    )


@app.route("/api/qa", methods=["POST"])
@login_required
def api_qa():
    data = request.get_json(silent=True) or {}
    question = (data.get("question") or "").strip()
    use_agents = bool(data.get("use_agents", True))

    st = _store_for_user()
    branch = st.get("with_agents") if use_agents else st.get("without_agents")
    if not branch or not branch.get("graph"):
        return jsonify({"ok": False, "error": "No graph available yet. Run the pipeline first."}), 400

    graph = branch["graph"]
    answer = qa_engine.answer_question(question, graph)
    return jsonify({"ok": True, "answer": answer})


init_db()


if __name__ == "__main__":
    app.run(debug=True, host="0.0.0.0", port=5000)
