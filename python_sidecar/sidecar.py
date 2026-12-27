import os
import tempfile
from pathlib import Path
from typing import List

from fastapi import FastAPI, File, HTTPException, UploadFile
from pydantic import BaseModel

EMBED_MODEL_NAME = os.getenv(
    "CLERK_EMBED_MODEL", "ibm-granite/granite-embedding-small-english-r2"
)

app = FastAPI(title="Clerk Local Docling & Embeddings Sidecar")

_converter = None
_embedder = None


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


class EmbedRequest(BaseModel):
    texts: List[str]


@app.get("/health")
def health():
    return {
        "ok": True,
        "embed_model": EMBED_MODEL_NAME,
        "converter_loaded": _converter is not None,
        "embedder_loaded": _embedder is not None,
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


if __name__ == "__main__":
    import uvicorn

    port = int(os.getenv("CLERK_SIDECAR_PORT", "8001"))
    uvicorn.run(app, host="127.0.0.1", port=port)
