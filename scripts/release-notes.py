import hashlib
import html
import re
import subprocess
import sys
from functools import cache
from pathlib import Path
from zipfile import ZipFile

import ctranslate2
import sentencepiece


# Argos Translate 1.9 models, downloaded from the official package index.
MODEL_SHA256 = {
    "en_zh": "433e7c4f034d87fbe2353161e05f18646d7999452f801a4e1f0378522b9850ab",
    "zh_en": "62e7af5a3a48b530e47b7b3e5c78c2de79073ecd815750d2bf3ab35b4a67da2d",
}


@cache
def load_model(directory: Path, pair: str):
    archive = directory / f"{pair}.argosmodel"
    with archive.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != MODEL_SHA256[pair]:
            raise ValueError(f"Unexpected checksum for {archive.name}")
    model = f"translate-{pair}-1_9"
    with ZipFile(archive) as package:
        for file in ("sentencepiece.model", "model/config.json", "model/shared_vocabulary.json", "model/model.bin"):
            package.extract(f"{model}/{file}", directory)
    root = directory / model
    return (
        sentencepiece.SentencePieceProcessor(model_file=str(root / "sentencepiece.model")),
        ctranslate2.Translator(str(root / "model"), device="cpu"),
    )


def translate(text: str, directory: Path, pair: str) -> str:
    tokenizer, translator = load_model(directory, pair)
    tokens = tokenizer.encode(text, out_type=str)
    [result] = translator.translate_batch([tokens], replace_unknowns=True, length_penalty=0.2)
    return tokenizer.decode(result.hypotheses[0]).replace("▁", " ").strip()


def markdown(text: str) -> str:
    return re.sub(r"([\\`*_\[\]~])", r"\\\1", html.escape(text, quote=False))


def main(tag: str, directory: Path) -> None:
    tag_ref = f"refs/tags/{tag}"
    commit = subprocess.check_output(["git", "rev-parse", "--verify", f"{tag_ref}^{{commit}}"], text=True).strip()
    previous = subprocess.run(
        ["git", "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--match", "[0-9]*",
         "--exclude", tag, commit],
        capture_output=True, text=True,
    ).stdout.strip()
    history = f"refs/tags/{previous}..{commit}" if previous else commit
    commits = subprocess.check_output(["git", "log", "--no-merges", "--format=%h%x09%s", history, "--"], text=True)
    chinese = []
    english = []
    for line in commits.splitlines():
        sha, subject = line.split("\t", 1)
        prefix, separator, summary = subject.partition(": ")
        if not separator or not re.fullmatch(r"[a-z]+(?:\([^)]+\))?!?", prefix):
            prefix, summary = "", subject
        label = f"`{markdown(prefix)}` " if prefix else ""
        if re.search(r"[\u3400-\u9fff]", summary):
            zh, en = summary, translate(summary, directory, "zh_en")
        else:
            zh, en = translate(summary, directory, "en_zh"), summary
        chinese.append(f"- {label}{markdown(zh or summary)} (`{sha}`)")
        english.append(f"- {label}{markdown(en or summary)} (`{sha}`)")

    print(f"## 更新日志 · {markdown(tag)}\n")
    print("\n".join(chinese) or "此版本没有新增提交。")
    print(f"\n## Changelog · {markdown(tag)}\n")
    print("\n".join(english) or "This release has no new commits.")


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
