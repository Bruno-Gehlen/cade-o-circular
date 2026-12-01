import { MAP_STYLES, DARK_COLOR_TWEAKS, colorTweaksForLayers } from './mapConfig.js';

// Camada de abstração do mapa, agora sobre o MapLibre GL JS (tiles vetoriais).
//
// O BusTracker conversa com o mapa APENAS por esta classe, então a API pública
// (init/on/setView/addMarker/removeMarker/addPolyline/… e os Maps `markers` e
// `polylines`) foi mantida idêntica à versão Leaflet. Os "marcadores" e as
// "polylines" devolvidos são wrappers leves que expõem os mesmos métodos que o
// BusTracker usava no Leaflet (setLatLng, setIcon, getElement, getPopup,
// setPopupContent, setStyle…), traduzindo cada chamada para o MapLibre.
//
// Diferenças internas relevantes:
//  - MapLibre usa a ordem [lng, lat]; o Leaflet usava [lat, lng]. A conversão
//    acontece toda dentro desta classe — o BusTracker segue passando [lat, lng].
//  - Marcadores continuam sendo nós DOM (como os divIcon do Leaflet), o que
//    preserva as gotas em SVG, a rotação via CSS e os popups por clique.
//  - As rotas/linhas viram camadas GeoJSON desenhadas pela GPU (mais leves que
//    as polylines SVG do Leaflet).
//  - O tema claro/escuro troca o ESTILO do mapa (dois estilos vetoriais), em vez
//    de inverter os tiles por filtro CSS.

const STOPS_SOURCE = 'stops-src';
const STOPS_LAYER = 'stops-circle';
const BUSES_SOURCE = 'buses-src';
const BUS_DROP_LAYER = 'buses-drop';
const BUS_LABEL_LAYER = 'buses-label';
const BUS_ACC_LAYER = 'buses-acc';

// Converte o dashArray do Leaflet ("6 8", em px) para o formato do MapLibre
// (múltiplos da largura da linha). Ex.: "6 8" com weight 3 → [2, 2.67].
function parseDashArray(dashArray, weight = 1) {
  if (!dashArray) return null;
  const parts = String(dashArray)
    .split(/[ ,]+/)
    .map((n) => parseFloat(n))
    .filter((n) => !isNaN(n) && n >= 0);
  if (parts.length === 0) return null;
  const w = weight > 0 ? weight : 1;
  return parts.map((p) => Math.max(0.1, p / w));
}

// Wrapper de marcador: reproduz os métodos que o BusTracker chamava nos
// marcadores do Leaflet. É um objeto simples, então propriedades avulsas
// (ex.: _busRenderedDir/_busRenderedDark) continuam podendo ser gravadas nele.
class MarkerHandle {
  constructor(manager, id, mlMarker, popup, el) {
    this._manager = manager;
    this.id = id;
    this._marker = mlMarker;
    this._popup = popup || null;
    this._el = el;
  }

  setLatLng(latlng) {
    const [lat, lng] = Array.isArray(latlng) ? latlng : [latlng.lat, latlng.lng];
    this._marker.setLngLat([lng, lat]);
    return this;
  }

  // Recebe o descritor devolvido por createDivIcon ({ html }) ou uma string HTML.
  setIcon(icon) {
    const html = icon && icon.html != null ? icon.html : typeof icon === 'string' ? icon : '';
    this._el.innerHTML = html;
    return this;
  }

  // Devolve o nó DOM do marcador (a gota/ponto vive dentro dele), para o
  // BusTracker aplicar a rotação via a variável CSS --rotation.
  getElement() {
    return this._el;
  }

  getPopup() {
    return this._popup;
  }

  setPopupContent(html) {
    if (this._popup) this._popup.setHTML(html);
    return this;
  }

  remove() {
    try { this._marker.remove(); } catch (e) {}
  }
}

// Wrapper de polyline: guarda os pontos e o estilo e materializa uma fonte
// GeoJSON + uma camada `line` no MapLibre. Reexpõe setStyle({ color, weight,
// opacity }) como o Leaflet.
class PolylineHandle {
  constructor(manager, id, latlngs, options = {}) {
    this._manager = manager;
    this.id = id;
    this.sourceId = `poly-src::${id}`;
    this.layerId = `poly-lyr::${id}`;
    this.arrowLayerId = `poly-arr::${id}`;
    this._latlngs = Array.isArray(latlngs) ? latlngs : [];
    this.options = {
      color: options.color || '#3388ff',
      weight: options.weight != null ? options.weight : 3,
      opacity: options.opacity != null ? options.opacity : 1,
      dashArray: options.dashArray || null,
      // Setinhas ao longo da rota, no sentido em que os pontos foram dados
      arrows: !!options.arrows,
    };
  }

  _geojson() {
    return {
      type: 'Feature',
      properties: {},
      geometry: {
        type: 'LineString',
        // [lat, lng] (Leaflet/BusTracker) → [lng, lat] (MapLibre/GeoJSON)
        coordinates: this._latlngs
          .filter((p) => Array.isArray(p) && p.length >= 2)
          .map(([lat, lng]) => [lng, lat]),
      },
    };
  }

  _paint() {
    const paint = {
      'line-color': this.options.color,
      'line-width': this.options.weight,
      'line-opacity': this.options.opacity,
    };
    const dash = parseDashArray(this.options.dashArray, this.options.weight);
    if (dash) paint['line-dasharray'] = dash;
    return paint;
  }

  // Adiciona (ou re-adiciona, após uma troca de estilo) a fonte e a camada.
  // Idempotente: se a fonte já existe, não faz nada.
  addToMap() {
    const map = this._manager.map;
    // Usa a flag _styleReady (ligada no primeiro style.load) em vez de
    // isStyleLoaded(): esta última fica FALSA por instantes logo após adicionar
    // uma fonte, o que fazia a 2ª rota de uma linha (ida+volta), adicionada em
    // sequência, ser descartada — só um sentido aparecia. Depois que o estilo
    // carregou, addSource/addLayer funcionam mesmo com outra fonte ainda
    // processando; antes disso, a rota é (re)adicionada em _onStyleReady.
    if (!map || !this._manager._styleReady) return;
    if (map.getSource(this.sourceId)) return;
    try {
      map.addSource(this.sourceId, { type: 'geojson', data: this._geojson() });
      map.addLayer({
        id: this.layerId,
        type: 'line',
        source: this.sourceId,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: this._paint(),
      // Rotas sempre ABAIXO das paradas e ônibus (camadas da GPU)
      }, map.getLayer(STOPS_LAYER) ? STOPS_LAYER : undefined);
      if (this.options.arrows) {
        map.addLayer({
          id: this.arrowLayerId,
          type: 'symbol',
          source: this.sourceId,
          layout: {
            'symbol-placement': 'line',
            'symbol-spacing': 90,
            'icon-image': `arrow|${this.options.color}`,
            'icon-rotation-alignment': 'map',
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
          },
          paint: { 'icon-opacity': this.options.opacity },
        }, map.getLayer(STOPS_LAYER) ? STOPS_LAYER : undefined);
      }
    } catch (e) {
      console.error('Erro ao adicionar camada de linha:', e);
    }
  }

  setStyle({ color, weight, opacity } = {}) {
    if (color != null) this.options.color = color;
    if (weight != null) this.options.weight = weight;
    if (opacity != null) this.options.opacity = opacity;
    const map = this._manager.map;
    if (map && map.getLayer(this.layerId)) {
      try {
        if (color != null) map.setPaintProperty(this.layerId, 'line-color', color);
        if (weight != null) map.setPaintProperty(this.layerId, 'line-width', weight);
        if (opacity != null) map.setPaintProperty(this.layerId, 'line-opacity', opacity);
        if (color != null && map.getLayer(this.arrowLayerId)) {
          map.setLayoutProperty(this.arrowLayerId, 'icon-image', `arrow|${color}`);
        }
      } catch (e) {}
    }
    return this;
  }

  remove() {
    const map = this._manager.map;
    if (!map) return;
    try { if (map.getLayer(this.arrowLayerId)) map.removeLayer(this.arrowLayerId); } catch (e) {}
    try { if (map.getLayer(this.layerId)) map.removeLayer(this.layerId); } catch (e) {}
    try { if (map.getSource(this.sourceId)) map.removeSource(this.sourceId); } catch (e) {}
  }
}

export default class MapManager {
  constructor() {
    this.map = null;
    this.markers = new Map();
    this.polylines = new Map();

    // Relay de eventos de popup (o MapLibre não tem eventos popupopen/popupclose
    // no mapa como o Leaflet — emitimos os nossos a partir dos eventos do popup).
    this._listeners = new Map(); // eventName -> Set(cb)
    this._openPopup = null;      // popup atualmente aberto (UX de 1 popup por vez)

    this._theme = 'dark';
    this._styleUrls = MAP_STYLES;
    // Vira true no primeiro style.load e volta a false durante uma troca de
    // estilo (tema). Enquanto false, as rotas ficam pendentes e são
    // materializadas em _onStyleReady quando o estilo termina de carregar.
    this._styleReady = false;
  }

  init(containerId, center = [0, 0], zoom = 13) {
    const [lat, lng] = center;
    this._theme = this._themeFromDom();

    this.map = new maplibregl.Map({
      container: containerId,
      style: this._styleUrls[this._theme] || this._styleUrls.dark,
      center: [lng, lat], // MapLibre usa [lng, lat]
      zoom,
      attributionControl: false,
      // Mapa plano, sempre voltado ao Norte — as gotas dos ônibus são alinhadas à
      // tela por CSS, então permitir rotação/inclinação descasaria as gotas das
      // rotas. Mantemos a mesma experiência "chapada" do Leaflet.
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      maxPitch: 0,
    });

    // Zoom por toque continua (pinça), mas sem rotação por dois dedos.
    if (this.map.touchZoomRotate && this.map.touchZoomRotate.disableRotation) {
      this.map.touchZoomRotate.disableRotation();
    }

    // Atribuição compacta (obrigatória para OSM/OpenMapTiles); discreta no canto.
    this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

    // As rotas (camadas GeoJSON) são apagadas a cada troca de estilo (tema);
    // re-adiciona todas quando um novo estilo termina de carregar. Também cobre
    // o primeiro carregamento. O realce de cor (água/verde) é reaplicado junto,
    // pois também é perdido na troca de estilo.
    this.map.on('style.load', () => this._onStyleReady());
    this.map.once('load', () => this._onStyleReady());

    // Troca o estilo do mapa quando o tema (data-color-scheme no <body>) muda —
    // assim o BusTracker não precisa saber nada sobre o provedor de tiles.
    this._observeTheme();

    // Ícones dos ônibus (gota colorida e rótulo) são gerados sob demanda
    // quando uma camada pede uma imagem que o estilo não tem — inclusive após
    // cada troca de estilo, que apaga as imagens adicionadas.
    this.map.on('styleimagemissing', (e) => this._generateImage(e.id));
    // O selo de cadeirante usa a fonte de ícones; se foi desenhado antes de ela
    // carregar (com o ♿ de reserva), redesenha quando ela estiver pronta.
    document.fonts?.load('9px remixicon').then(() => {
      if (this.map?.hasImage('wheel')) {
        this.map.removeImage('wheel');
        this._generateImage('wheel');
      }
    }).catch(() => {});

    // Cliques nas camadas da GPU viram eventos para o BusTracker. Ônibus têm
    // prioridade sobre paradas quando os dois estão sob o dedo.
    this.map.on('click', BUS_DROP_LAYER, (e) => {
      const f = e.features && e.features[0];
      if (f) this._emit('busclick', { id: f.properties.id });
    });
    this.map.on('click', STOPS_LAYER, (e) => {
      const f = e.features && e.features[0];
      if (!f) return;
      if (this.map.getLayer(BUS_DROP_LAYER) &&
          this.map.queryRenderedFeatures(e.point, { layers: [BUS_DROP_LAYER] }).length) return;
      this._emit('stopclick', { stopId: f.properties.stopId, lineCode: f.properties.lineCode });
    });
    for (const layer of [STOPS_LAYER, BUS_DROP_LAYER]) {
      this.map.on('mouseenter', layer, () => { this.map.getCanvas().style.cursor = 'pointer'; });
      this.map.on('mouseleave', layer, () => { this.map.getCanvas().style.cursor = ''; });
    }

    return this.map;
  }

  // ---- Paradas e ônibus como camadas da GPU --------------------------------
  // Antes cada parada/ônibus era um nó DOM que o MapLibre reposicionava a cada
  // quadro do arrasto (centenas de paradas com todas as linhas ligadas). Agora
  // são duas fontes GeoJSON desenhadas pela GPU, como as rotas.

  // stops: [{ stopId, lat, lng, color, lineCode }]
  setStops(stops) {
    this._stopsData = {
      type: 'FeatureCollection',
      features: stops.map((st) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [st.lng, st.lat] },
        properties: { stopId: st.stopId, color: st.color, lineCode: st.lineCode },
      })),
    };
    const src = this.map && this.map.getSource(STOPS_SOURCE);
    if (src) src.setData(this._stopsData);
  }

  // buses: [{ id, lat, lng, direction, color, label, labelColor }]
  // Os ônibus DESLIZAM da posição anterior para a nova (e giram pelo menor
  // ângulo) em vez de pular a cada atualização.
  setBuses(buses) {
    const now = performance.now();
    const prev = this._busAnim ? this._currentBusPositions(now) : new Map();
    this._busAnim = {
      start: now,
      duration: 1500,
      items: buses.map((b) => {
        const from = prev.get(b.id);
        // Salto grande (garagem, GPS ruim) ou ônibus novo: aparece direto
        const far = !from || Math.abs(from.lat - b.lat) + Math.abs(from.lng - b.lng) > 0.01;
        return {
          ...b,
          from: far ? { lat: b.lat, lng: b.lng, rot: b.direction || 0 } : from,
          props: {
            id: b.id,
            drop: `drop|${b.color}|${this._themeFromDom()}`,
            lbl: `lbl|${b.label}|${b.labelColor}`,
            acc: !!b.accessible,
          },
        };
      }),
    };
    if (!this._busRaf) this._busRaf = requestAnimationFrame(() => this._stepBuses());
  }

  _currentBusPositions(now) {
    const anim = this._busAnim;
    const t = Math.min(1, (now - anim.start) / anim.duration);
    const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // easeInOut
    const out = new Map();
    for (const it of anim.items) {
      const to = it.direction || 0;
      const dRot = ((to - it.from.rot + 540) % 360) - 180;
      out.set(it.id, {
        lat: it.from.lat + (it.lat - it.from.lat) * e,
        lng: it.from.lng + (it.lng - it.from.lng) * e,
        rot: (it.from.rot + dRot * e + 360) % 360,
      });
    }
    return out;
  }

  _stepBuses() {
    this._busRaf = null;
    const anim = this._busAnim;
    if (!anim) return;
    const now = performance.now();
    const pos = this._currentBusPositions(now);
    this._busesData = {
      type: 'FeatureCollection',
      features: anim.items.map((it) => {
        const p = pos.get(it.id);
        return {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
          properties: { ...it.props, rot: p.rot },
        };
      }),
    };
    const src = this.map && this.map.getSource(BUSES_SOURCE);
    if (src) src.setData(this._busesData);
    // Aba em segundo plano: sem animação (rAF pausa); termina direto
    if (now - anim.start < anim.duration && !document.hidden) {
      this._busRaf = requestAnimationFrame(() => this._stepBuses());
    } else if (now - anim.start < anim.duration) {
      anim.start = -Infinity;
      this._stepBuses();
    }
  }

  // Posição exibida agora de um ônibus (acompanha a animação), p/ o popup
  getBusPosition(id) {
    if (!this._busAnim) return null;
    return this._currentBusPositions(performance.now()).get(id) || null;
  }

  _ensureDataLayers() {
    const map = this.map;
    const empty = { type: 'FeatureCollection', features: [] };
    if (!map.getSource(STOPS_SOURCE)) {
      map.addSource(STOPS_SOURCE, { type: 'geojson', data: this._stopsData || empty });
    }
    if (!map.getLayer(STOPS_LAYER)) {
      map.addLayer({
        id: STOPS_LAYER,
        type: 'circle',
        source: STOPS_SOURCE,
        paint: {
          'circle-radius': 4,
          'circle-color': ['get', 'color'],
          'circle-stroke-width': 2,
          'circle-stroke-color': '#ffffff',
        },
      });
    }
    if (!map.getSource(BUSES_SOURCE)) {
      map.addSource(BUSES_SOURCE, { type: 'geojson', data: this._busesData || empty });
    }
    const symbolBase = {
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    };
    if (!map.getLayer(BUS_DROP_LAYER)) {
      map.addLayer({
        id: BUS_DROP_LAYER,
        type: 'symbol',
        source: BUSES_SOURCE,
        layout: {
          ...symbolBase,
          'icon-image': ['get', 'drop'],
          // A gota aponta para o Norte em 0°; gira com o rumo do ônibus.
          'icon-rotate': ['get', 'rot'],
          'icon-rotation-alignment': 'map',
        },
      });
    }
    if (!map.getLayer(BUS_ACC_LAYER)) {
      // Selo de acessibilidade (cadeirante) no canto da gota
      map.addLayer({
        id: BUS_ACC_LAYER,
        type: 'symbol',
        source: BUSES_SOURCE,
        filter: ['==', ['get', 'acc'], true],
        layout: { ...symbolBase, 'icon-image': 'wheel', 'icon-offset': [11, -11], 'icon-rotation-alignment': 'viewport' },
      });
    }
    if (!map.getLayer(BUS_LABEL_LAYER)) {
      map.addLayer({
        id: BUS_LABEL_LAYER,
        type: 'symbol',
        source: BUSES_SOURCE,
        // Rótulo sempre na horizontal, por cima da gota
        layout: { ...symbolBase, 'icon-image': ['get', 'lbl'], 'icon-rotation-alignment': 'viewport' },
      });
    }
  }

  // Desenha num canvas a imagem pedida pelo estilo. ids:
  //   drop|<cor>|<tema>  → gota com borda branca e sombra
  //   lbl|<texto>|<cor>  → código da linha
  _generateImage(id) {
    if (!this.map || this.map.hasImage(id)) return;
    const [kind, a, b] = String(id).split('|');
    const ratio = 2;
    let w, h, draw;
    if (kind === 'drop') {
      w = 36; h = 36;
      draw = (ctx) => {
        // mesmo caminho do SVG antigo (viewBox 65), reduzido para ~27px
        const k = 27 / 65;
        ctx.translate((w - 65 * k) / 2, (h - 65 * k) / 2);
        ctx.scale(k, k);
        const path = new Path2D('M31.993 2C20.563 17.624 14 32.007 14 43.827C14 53.859 22.064 62 32.001 62C41.946 62 50 53.859 50 43.827C50 32.007 43.245 17.383 31.993 2z');
        ctx.shadowColor = b === 'dark' ? 'rgba(0,0,0,0.6)' : 'rgba(0,0,0,0.3)';
        ctx.shadowBlur = 1.5 * ratio;
        ctx.shadowOffsetY = 2 * ratio;
        ctx.fillStyle = a;
        ctx.fill(path);
        ctx.shadowColor = 'transparent';
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke(path);
      };
    } else if (kind === 'wheel') {
      // Selo azul com o ícone de cadeirante (fonte Remix Icon; ♿ se não carregou)
      w = 14; h = 14;
      draw = (ctx) => {
        ctx.fillStyle = '#1d6fd8';
        ctx.beginPath(); ctx.arc(7, 7, 6.5, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 1.2; ctx.strokeStyle = '#ffffff'; ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const hasFont = document.fonts && document.fonts.check('9px remixicon');
        ctx.font = hasFont ? '9px remixicon' : '8px sans-serif';
        ctx.fillText(hasFont ? '\uf2bd' : '♿', 7, 7.5);
      };
    } else if (kind === 'arrow') {
      // Chevron apontando para +x (sentido da linha com symbol-placement line)
      w = 12; h = 12;
      draw = (ctx) => {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2.2;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(4, 2.5); ctx.lineTo(8.5, 6); ctx.lineTo(4, 9.5);
        ctx.stroke();
      };
    } else if (kind === 'lbl') {
      w = 20; h = 14;
      draw = (ctx) => {
        ctx.font = '600 10px Inter, -apple-system, sans-serif';
        ctx.fillStyle = b;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(a, w / 2, h / 2 + 1);
      };
    } else {
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w * ratio;
    canvas.height = h * ratio;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    draw(ctx);
    try {
      this.map.addImage(id, ctx.getImageData(0, 0, canvas.width, canvas.height), { pixelRatio: ratio });
    } catch (e) {}
  }

  // Abre um popup avulso (paradas/ônibus agora não são nós DOM com popup
  // próprio). Dispara os mesmos popupopen/popupclose de antes.
  openPopup(lat, lng, html) {
    if (!this.map) return null;
    const popup = new maplibregl.Popup({ offset: 14, closeButton: true, closeOnClick: true, maxWidth: '260px' })
      .setLngLat([lng, lat])
      .setHTML(html);
    popup.setContent = (h) => popup.setHTML(h);
    popup.on('open', () => this._onPopupOpen(popup));
    popup.on('close', () => this._onPopupClose(popup));
    popup.addTo(this.map);
    return popup;
  }

  _themeFromDom() {
    return document.body && document.body.getAttribute('data-color-scheme') === 'light'
      ? 'light'
      : 'dark';
  }

  _observeTheme() {
    if (typeof MutationObserver === 'undefined' || !document.body) return;
    this._themeObserver = new MutationObserver(() => {
      const theme = this._themeFromDom();
      if (theme !== this._theme) this._applyTheme(theme);
    });
    this._themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-color-scheme'],
    });
  }

  _applyTheme(theme) {
    this._theme = theme;
    const url = this._styleUrls[theme] || this._styleUrls.dark;
    if (!this.map) return;
    // setStyle apaga as fontes/camadas próprias (rotas); os marcadores (nós DOM)
    // sobrevivem. As rotas voltam no handler de style.load com a cor já atual.
    // Marca o estilo como "não pronto" até o próximo style.load para que rotas
    // adicionadas nesse meio-tempo fiquem pendentes em vez de se perderem.
    this._styleReady = false;
    this.map.setStyle(url);
  }

  _onStyleReady() {
    this._styleReady = true;
    this._applyColorTweaks();
    try { this._ensureDataLayers(); } catch (e) { console.error('Erro ao criar camadas de paradas/ônibus:', e); }
    this._readdPolylines();
  }

  _readdPolylines() {
    for (const poly of this.polylines.values()) {
      poly.addToMap();
    }
  }

  // "Um pouco de cor" no tema escuro: recolore água e áreas verdes do basemap.
  // Casado por source-layer do OpenMapTiles (ver colorTweaksForLayers), então é
  // agnóstico de provedor e degrada em silêncio se uma camada não existir.
  _applyColorTweaks() {
    if (this._theme !== 'dark' || !DARK_COLOR_TWEAKS || !this.map) return;
    let layers;
    try { layers = this.map.getStyle().layers; } catch (e) { return; }
    for (const t of colorTweaksForLayers(layers, DARK_COLOR_TWEAKS)) {
      try { this.map.setPaintProperty(t.id, t.prop, t.value); } catch (e) {}
    }
  }

  on(eventName, cb) {
    if (!this.map) return;
    if (['popupopen', 'popupclose', 'stopclick', 'busclick'].includes(eventName)) {
      if (!this._listeners.has(eventName)) this._listeners.set(eventName, new Set());
      this._listeners.get(eventName).add(cb);
      return;
    }
    // movestart/moveend e demais eventos nativos do mapa
    this.map.on(eventName, cb);
  }

  _emit(eventName, payload) {
    const set = this._listeners.get(eventName);
    if (!set) return;
    for (const cb of set) {
      try { cb(payload); } catch (e) { console.error(e); }
    }
  }

  setView(latlng, zoom) {
    if (!this.map) return;
    const [lat, lng] = Array.isArray(latlng) ? latlng : [latlng.lat, latlng.lng];
    const opts = { center: [lng, lat] };
    if (zoom != null) opts.zoom = zoom;
    // jumpTo = reposicionamento instantâneo, equivalente ao setView do Leaflet
    // (dispara movestart/moveend, então a lógica de recolher a UI segue valendo).
    this.map.jumpTo(opts);
  }

  // Mantido por compatibilidade: agora devolve apenas um descritor de ícone.
  // O setIcon do MarkerHandle lê o campo `html`.
  createDivIcon({ html = '', iconSize = [24, 24], iconAnchor } = {}) {
    return { html, iconSize, iconAnchor };
  }

  addMarker(id, lat, lng, { iconHtml = '', iconSize = [24, 24], iconAnchor = null, popupHtml = '', pane = null } = {}) {
    if (!this.map) return null;
    this.removeMarker(id);

    // Elemento-raiz do marcador: o MapLibre escreve o transform de posição AQUI;
    // a gota/ponto (com a sua própria rotação) fica nos filhos, intocada.
    const el = document.createElement('div');
    el.className = 'ml-marker';
    el.innerHTML = iconHtml;

    // Empilhamento equivalente aos panes do Leaflet: paradas ABAIXO dos ônibus,
    // usuário ACIMA de tudo. O MapLibre (v5) não sobrescreve o z-index dos
    // marcadores, então este valor é estável.
    el.style.zIndex = pane === 'stopPane' ? '590' : id === 'user-location' ? '700' : '600';

    const marker = new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([lng, lat])
      .addTo(this.map);

    let popup = null;
    if (popupHtml) {
      popup = new maplibregl.Popup({
        offset: 16,
        closeButton: true,
        closeOnClick: true,
        maxWidth: '260px',
      }).setHTML(popupHtml);
      // Alias compatível com o Leaflet: o BusTracker chama popup.setContent(...)
      // no popup aberto (this._openStopPopup) para reescrever a previsão.
      popup.setContent = (html) => popup.setHTML(html);
      popup.on('open', () => this._onPopupOpen(popup));
      popup.on('close', () => this._onPopupClose(popup));
      marker.setPopup(popup);
    }

    const handle = new MarkerHandle(this, id, marker, popup, el);
    this.markers.set(id, handle);
    return handle;
  }

  _onPopupOpen(popup) {
    // UX de 1 popup por vez (como o Leaflet): fecha o anterior ao abrir outro.
    if (this._openPopup && this._openPopup !== popup) {
      try { this._openPopup.remove(); } catch (e) {}
    }
    this._openPopup = popup;
    this._emit('popupopen', { popup });
  }

  _onPopupClose(popup) {
    if (this._openPopup === popup) this._openPopup = null;
    this._emit('popupclose', { popup });
  }

  removeMarker(id) {
    const handle = this.markers.get(id);
    if (!handle) return;
    if (this._openPopup && handle._popup === this._openPopup) this._openPopup = null;
    handle.remove();
    this.markers.delete(id);
  }

  removeMarkersByPrefix(prefix) {
    for (const [key, handle] of Array.from(this.markers.entries())) {
      if (key.startsWith(prefix)) {
        if (this._openPopup && handle._popup === this._openPopup) this._openPopup = null;
        handle.remove();
        this.markers.delete(key);
      }
    }
  }

  addPolyline(id, latlngs = [], options = {}) {
    if (!this.map) return null;
    this.removePolyline(id);
    try {
      const handle = new PolylineHandle(this, id, latlngs, options);
      this.polylines.set(id, handle);
      // Adiciona já, se o estilo estiver pronto; senão o handler de style.load
      // (registrado no init) a materializa quando o estilo terminar de carregar.
      handle.addToMap();
      return handle;
    } catch (e) {
      console.error('Erro ao adicionar polyline:', e);
      return null;
    }
  }

  removePolyline(id) {
    const handle = this.polylines.get(id);
    if (!handle) return;
    handle.remove();
    this.polylines.delete(id);
  }

  removePolylinesByPrefix(prefix) {
    for (const [key, handle] of Array.from(this.polylines.entries())) {
      if (key.startsWith(prefix)) {
        handle.remove();
        this.polylines.delete(key);
      }
    }
  }

  clearPolylines() {
    for (const handle of this.polylines.values()) handle.remove();
    this.polylines.clear();
  }

  clearMarkers() {
    for (const handle of this.markers.values()) handle.remove();
    this.markers.clear();
    this._openPopup = null;
  }

  getMap() { return this.map; }
}
