import os
import json
import tempfile
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

EMBED_MODEL_NAME = os.getenv(
    "CLERK_EMBED_MODEL", "ibm-granite/granite-embedding-small-english-r2"
)
GGUF_PATH = os.getenv("CLERK_GGUF_PATH", "").strip()
GGUF_REPO = os.getenv("CLERK_GGUF_REPO", "Qwen/Qwen2.5-1.5B-Instruct-GGUF")
GGUF_FILE = os.getenv("CLERK_GGUF_FILE", "qwen2.5-1.5b-instruct-q4_k_m.gguf")
LLM_THREADS = int(os.getenv("CLERK_LLM_THREADS", str(max(1, (os.cpu_count() or 4) // 2))))
LLM_CTX = int(os.getenv("CLERK_LLM_CTX", "2048"))
LLM_GPU_LAYERS = int(os.getenv("CLERK_GPU_LAYERS", "0"))

app = FastAPI(title="Clerk Local Docling, Embeddings & LLM Sidecar")

_converter = None
_embedder = None
_llm = None


def get_converter():
    global _converter
    if _converter is None:
        from docling.document_converter import DocumentConverter

        _converter = DocumentConverter()
    return _converter


def get_embedder():
    global _embedder
    if _embedder is None:
        from sentence_transformers import SentenceTransformer

        _embedder = SentenceTransformer(EMBED_MODEL_NAME)
    return _embedder


def get_llm():
    global _llm
    if _llm is None:
        from huggingface_hub import hf_hub_download
        from llama_cpp import Llama

        model_path = GGUF_PATH
        if not model_path:
            model_path = hf_hub_download(repo_id=GGUF_REPO, filename=GGUF_FILE)

        _llm = Llama(
            model_path=model_path,
            n_ctx=LLM_CTX,
            n_threads=LLM_THREADS,
            n_gpu_layers=LLM_GPU_LAYERS,
            verbose=False,
        )
    return _llm


class EmbedRequest(BaseModel):
    texts: List[str]


class GenerateRequest(BaseModel):
    prompt: str
    system: Optional[str] = None
    max_tokens: int = 260
    temperature: float = 0.1
    json_format: bool = False
    stream: bool = False


@app.get("/health")
def health():
    return {
        "ok": True,
        "embed_model": EMBED_MODEL_NAME,
        "llm_model": GGUF_PATH or f"{GGUF_REPO}/{GGUF_FILE}",
        "llm_threads": LLM_THREADS,
        "converter_loaded": _converter is not None,
        "embedder_loaded": _embedder is not None,
        "llm_loaded": _llm is not None,
    }


@app.post("/parse-pdf")
async def parse_pdf(file: UploadFile = File(...)):
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only .pdf files are supported.")

    suffix = Path(file.filename).suffix or ".pdf"
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp:
            tmp.write(await file.read())
            tmp_path = tmp.name

        converter = get_converter()
        result = converter.convert(tmp_path)
        doc = result.document

        pages = []
        if hasattr(doc, "pages") and doc.pages:
            for page_no in sorted(doc.pages.keys()):
                page_md = doc.export_to_markdown(page_no=page_no).strip()
                if page_md:
                    pages.append({"page_number": int(page_no), "text": page_md})

        if not pages:
            full_md = doc.export_to_markdown().strip()
            if full_md:
                pages.append({"page_number": 1, "text": full_md})

        if not pages:
            raise HTTPException(
                status_code=422,
                detail="Docling OCR could not extract readable text from this PDF.",
            )

        return {"file_name": file.filename, "pages": pages}
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    finally:
        if tmp_path and os.path.exists(tmp_path):
            os.remove(tmp_path)


@app.post("/embed")
def embed(req: EmbedRequest):
    if not req.texts:
        return {"embeddings": []}
    model = get_embedder()
    vectors = model.encode(req.texts, normalize_embeddings=True)
    return {"embeddings": vectors.tolist()}


@app.post("/generate")
def generate(req: GenerateRequest):
    if not req.prompt.strip():
        raise HTTPException(status_code=400, detail="Prompt must not be empty.")
    try:
        llm = get_llm()
        messages = []
        if req.system:
            messages.append({"role": "system", "content": req.system})
        messages.append({"role": "user", "content": req.prompt})

        kwargs = {
            "messages": messages,
            "max_tokens": req.max_tokens,
            "temperature": req.temperature,
        }
        if req.json_format:
            kwargs["response_format"] = {"type": "json_object"}

        if req.stream:
            def stream_response():
                try:
                    for event in llm.create_chat_completion(**kwargs, stream=True):
                        content = event["choices"][0]["delta"].get("content") or ""
                        if content:
                            yield json.dumps({"response": content}) + "\n"
                    yield json.dumps({"done": True}) + "\n"
                except Exception as exc:
                    yield json.dumps({"error": str(exc)}) + "\n"

            return StreamingResponse(stream_response(), media_type="application/x-ndjson")

        completion = llm.create_chat_completion(**kwargs)
        content = completion["choices"][0]["message"]["content"] or ""
        return {"response": content.strip()}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("CLERK_SIDECAR_PORT", "8001"))
    uvicorn.run(app, host="127.0.0.1", port=port)
