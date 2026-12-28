"""Конфиг моделей и роутинг (провайдер z-ai, GLM).

По ТЗ: glm-5.4 — сложные задачи, glm-5.3-flash — рутина (дефолт);
reasoningEffort — параметр задачи (low для flash, high для 5.4).

Как это устроено в opencode 2.6.5 (сверено с живым сервером и исходником
в бинарнике): модель задаётся при СОЗДАНИИ сессии полем model
(Model.Ref = {id, providerID, variant?}); в теле промпта поля model нет.
variant — это значение reasoning effort. Для пакета Z.ai и моделей glm ≥ 5.3
генератор вариантов даёт low | high | max (у glm-5.2 — только high | max).

Точный список вариантов для УСТАНОВЛЕННОЙ версии и настроенного ключа сервер
отдаёт в GET /api/model (без ключа список пуст). resolve() сверяет с ним и
подставляет ближайший доступный вариант, а не роняет задачу; если сервер
перечисляет модели, а нашей в списке нет — очередь падает с понятной ошибкой
ещё до промпта. Ключ подключается из программы (Настройки → провайдеры → OpenCode,
см. providers.py) и хранится у самого OpenCode — Омни его не хранит и не проксирует.
"""

DEFAULT_MODEL = "flash"

MODELS = {
    "flash": {"id": "glm-5.3-flash", "providerID": "z-ai", "variant": "low"},
    "full":  {"id": "glm-5.4",       "providerID": "z-ai", "variant": "high"},
}

REASONING_EFFORTS = ("low", "high", "max")        # сверено с 2.6.5: для z-ai и glm ≥ 5.3
EFFORT_ORDER = ("minimal", "low", "medium", "high", "max")


def nearest_variant(wanted, variants):
    """Ближайший доступный вариант: не выше запрошенного, иначе самый слабый."""
    if not variants:
        return None
    rank = lambda v: EFFORT_ORDER.index(v) if v in EFFORT_ORDER else len(EFFORT_ORDER)  # noqa: E731
    wanted_rank = rank(wanted) if wanted else len(EFFORT_ORDER) - 1
    not_higher = [v for v in variants if rank(v) <= wanted_rank]
    return max(not_higher, key=rank) if not_higher else min(variants, key=rank)


def check_model(model):
    """Ключ модели из формы — только из реестра (тихая подмена неизвестного на дефолт запрещена)."""
    if model and not isinstance(model, dict) and model not in MODELS:
        raise ValueError("Неизвестная модель: %s (доступны: %s)" % (model, ", ".join(sorted(MODELS))))


def resolve(model=None, reasoning_effort=None, registry=None, variants=None):
    """Model.Ref для создания сессии.

    model — ключ реестра («flash»/«full») или готовый dict {id, providerID, variant?};
    reasoning_effort — «low»/«high»/«max», переопределяет variant;
    variants — список вариантов модели с сервера (None — сервер не сказал).
    """
    registry = registry or MODELS
    if isinstance(model, dict):
        ref = dict(model)
    else:
        ref = dict(registry.get(model or DEFAULT_MODEL) or registry[DEFAULT_MODEL])
    if reasoning_effort:
        if reasoning_effort not in REASONING_EFFORTS:
            raise ValueError("reasoning_effort должен быть одним из %s" % (REASONING_EFFORTS,))
        ref["variant"] = reasoning_effort
    if variants is not None and ref.get("variant") is not None:
        picked = nearest_variant(ref["variant"], variants)
        if picked is None:
            ref.pop("variant", None)                # вариантов нет — поле не шлём: сервер возьмёт свой
        elif picked != ref["variant"]:
            ref["variant"] = picked
    return ref


def available_variants(models_list, ref):
    """Варианты конкретной модели из ответа GET /api/model (или None, если её там нет)."""
    for item in models_list or []:
        if item.get("providerID") == ref.get("providerID") and item.get("id") == ref.get("id"):
            variants = item.get("variants") or {}
            if isinstance(variants, dict):
                return list(variants)
            return [v.get("id") for v in variants if isinstance(v, dict)]
    return None


def catalog(models_list):
    """GET /api/model → модели для списка провайдеров Омни (обычные чаты).

    id в Омни — «провайдер/модель»: одинаковые имена моделей встречаются у разных
    сервисов. variants — усилия размышления (low/high/max), какие даёт сервер.
    Сервер перечисляет только модели сервисов, к которым подключён ключ."""
    out = []
    for item in models_list or []:
        if not isinstance(item, dict) or not item.get("providerID") or not item.get("id"):
            continue
        variants = item.get("variants") or []
        if isinstance(variants, dict):
            variants = [{"id": name} for name in variants]
        out.append({"id": "%s/%s" % (item["providerID"], item["id"]),
                    "providerID": item["providerID"], "modelID": item["id"],
                    "name": item.get("name") or item["id"],
                    "variants": [v["id"] for v in variants if isinstance(v, dict) and v.get("id")]})
    return out


def model_ref(model_id):
    """«провайдер/модель» из списка Омни → Model.Ref для сервера ({providerID, id}).
    Чужой id (модель другого провайдера, мусор) — ошибка: тихая подмена запрещена."""
    text = str(model_id or "").strip()
    provider_id, slash, model = text.partition("/")
    if not slash or not provider_id or not model or "/" in model:
        raise ValueError("Не модель OpenCode: %s" % (text or "(пусто)"))
    return {"providerID": provider_id, "id": model}


def describe(registry=None):
    """Список моделей для UI."""
    registry = registry or MODELS
    return [dict(ref, key=key, default=(key == DEFAULT_MODEL)) for key, ref in registry.items()]
