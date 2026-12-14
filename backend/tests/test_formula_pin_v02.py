import hashlib
import pytest
import huggingface_hub
from peruse import parsing


def test_formula_snapshot_is_local_pinned_and_verified(tmp_path, monkeypatch):
    data=b'known weights'; (tmp_path/'model.safetensors').write_bytes(data)
    seen={}
    def download(repo, **kwargs):
        seen.update(repo=repo, **kwargs)
        return str(tmp_path)
    monkeypatch.setattr(huggingface_hub,'snapshot_download',download)
    monkeypatch.setattr(parsing,'FORMULA_SHA256',hashlib.sha256(data).hexdigest())
    assert parsing.pinned_formula_snapshot()==tmp_path
    assert seen=={'repo':parsing.FORMULA_REPOSITORY,'revision':parsing.FORMULA_REVISION,'local_files_only':True}
    (tmp_path/'model.safetensors').write_bytes(b'wrong')
    with pytest.raises(parsing.FormulaModelUnavailable): parsing.pinned_formula_snapshot()


def test_actual_docling_formula_engine_uses_verified_pinned_snapshot(tmp_path, monkeypatch):
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.accelerator_options import AcceleratorOptions
    from docling.models.stages.code_formula.code_formula_vlm_model import CodeFormulaVlmModel
    from transformers import AutoProcessor
    data=b'formula fixture'; (tmp_path/'model.safetensors').write_bytes(data)
    calls=[]
    def snapshot(repo, **kwargs):
        calls.append((repo,kwargs))
        return str(tmp_path)
    class Loaded(Exception): pass
    def stop_at_processor(path, **kwargs):
        assert str(path)==str(tmp_path)
        raise Loaded()
    monkeypatch.setattr(huggingface_hub,'snapshot_download',snapshot)
    monkeypatch.setattr(parsing,'FORMULA_SHA256',hashlib.sha256(data).hexdigest())
    monkeypatch.setattr(AutoProcessor,'from_pretrained',stop_at_processor)
    converter=parsing.DoclingParser(formula_enrichment=True)._converter()
    options=converter.format_to_options[InputFormat.PDF].pipeline_options
    assert options.code_formula_options.model_spec.revision == parsing.FORMULA_REVISION
    with pytest.raises(Loaded):
        CodeFormulaVlmModel(enabled=True,enable_remote_services=False,artifacts_path=None,
            options=options.code_formula_options,accelerator_options=AcceleratorOptions())
    assert calls == [(parsing.FORMULA_REPOSITORY,{'revision':parsing.FORMULA_REVISION,'local_files_only':True})]
    (tmp_path/'model.safetensors').write_bytes(b'corrupt')
    with pytest.raises(parsing.FormulaModelUnavailable):
        CodeFormulaVlmModel(enabled=True,enable_remote_services=False,artifacts_path=None,
            options=options.code_formula_options,accelerator_options=AcceleratorOptions())


def test_formula_model_rejects_unverified_engines(tmp_path, monkeypatch):
    from docling.datamodel.accelerator_options import AcceleratorOptions
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.vlm_engine_options import VlmEngineType
    from docling.models.inference_engines.vlm.auto_inline_engine import AutoInlineVlmEngine
    from docling.models.stages.code_formula.code_formula_vlm_model import CodeFormulaVlmModel
    monkeypatch.setattr(huggingface_hub,'snapshot_download',lambda *a,**k: pytest.fail('no download for unverified engines'))
    options=parsing.DoclingParser(formula_enrichment=True)._converter().format_to_options[InputFormat.PDF].pipeline_options
    # Simulate auto-selection choosing MLX (Apple Silicon) or vLLM (CUDA): the
    # SHA-256 check lives only on the Transformers path, so both must be refused.
    for engine in (VlmEngineType.MLX, VlmEngineType.VLLM):
        monkeypatch.setattr(AutoInlineVlmEngine,'_peruse_original_select_engine',lambda self, engine=engine: engine)
        with pytest.raises(parsing.FormulaModelUnavailable):
            CodeFormulaVlmModel(enabled=True,enable_remote_services=False,artifacts_path=None,
                options=options.code_formula_options,accelerator_options=AcceleratorOptions())
