import { isValidCoordinate, calculateOptimalZoom, formatTimeLocale, calculateBusDirection, getThemeAwareColor, buildShapeSegments, directionFromShapeSegments, distanceMeters, minutesBetweenTimes } from './utils.js';
import { busPopupHtml, renderBusLineItemHtml, userLocationMarkerHtml, userLocationPopupHtml, stopPopupHtml, stopArrivalsHtml } from './uiHelpers.js';
import MapManager from './mapManager.js';
import { stopCoords, lineStops } from './stopsData.js';
import shapesData from './shapesData.js';
import routeShapes from './routeShapes.js';

// Minutos de antecedência do aviso de chegada
const ARRIVAL_ALERT_MIN = 2;

export default class BusTracker {
  constructor(options = {}) {
    this.apiConfig = Object.assign({
      baseUrl: window.location.origin + '/api',
      // 10s entre atualizações; a barra de progresso lê este mesmo valor
      updateInterval: 10000,
      retryAttempts: 3
    }, options.apiConfig || {});
    this.busLines = options.busLines || [];
    this.uspLocation = options.uspLocation || { lat: -23.561, lng: -46.733 };
    this.map = null;
    this.mapManager = new MapManager();
    this.activeBusLines = new Set();
    this.shapeCache = new Map(); 
    this._shapeSegments = new Map(); // segmentos pré-computados por linha (alinhamento do marcador)
    this.busPositions = new Map();
    Object.keys(shapesData || {}).forEach(k => this.shapeCache.set(k, shapesData[k]));
    this.authenticated = false;
    this.userLocationMarker = null;
    this.locationTracking = false;
    this.userLocation = null;      // { lat, lng } da última leitura conhecida
    this.pinnedStop = null;        // parada fixada pelo usuário { id, name, lat, lon, lineCode }
    this._nearestStop = null;      // parada de referência atual (fixada ou mais próxima)
    this._nearestArrivals = null;  // última resposta de previsão da parada
    this._lastArrivalsFetch = 0;
    this._updateTimer = null;
    this._nextUpdateAt = null;
    this._progressTimer = null;
    this._savedUIState = null;
    // Popup de parada aberto e o timer que atualiza sua previsão de chegada
    this._openStopPopup = null;
    this._openStopId = null;
    this._openStopLineCode = '';
    // Ônibus exibidos: busId -> { lineCode, bus, lat, lng, direction }
    this._buses = new Map();
    this._openBusPopup = null;
    this._openBusId = null;
    this.init();
  }

  async init() {
    // Clientes de baixa capacidade (Android/pouca RAM) pagam caro por re-borrar
    // os pixels do mapa animado sob os overlays. Marca o documento para trocar
    // backdrop-filter por fundos sólidos (ver .no-blur no style.css). iOS/desktop
    // mantêm o efeito fosco.
    const ua = navigator.userAgent || '';
    const isAndroid = /Android/i.test(ua);
    const lowMem = (navigator.deviceMemory || 8) <= 4;
    if (isAndroid || lowMem) document.documentElement.classList.add('no-blur');

    this.setupUI();
    this.setupTheme();
    this.renderBusLines();
    this.bindEvents();
    this.setupStopSearch();
    this.setupArrivalAlert();
    this.restoreActiveLines();
    this.handleDeepLink();
    this.checkStatus();
    await this.preloadBusPositions();
    this.hideLoadingOverlay();
    this.startAutoUpdate();
    // document.getElementById('sidebar')?.classList.add('collapsed');
    document.getElementById('bottom-panel')?.classList.add('collapsed');
    console.log(`🧩 Serviço iniciado com ${this.busLines.length} linhas pré-configuradas`);
  }

  setupUI() {
    const self = this;
    this.mapManager.init('map', [this.uspLocation.lat, this.uspLocation.lng], 15);

    // Save current UI states once, then collapse top-controls, sidebar and bottom-panel while moving
    this.mapManager.on('movestart', () => {
      document.documentElement.classList.add('map-moving');
      if (!this._savedUIState) {
        const topEl = document.querySelector('.top-controls');
        const sidebarEl = document.getElementById('sidebar');
        const panelEl = document.getElementById('bottom-panel');
        this._savedUIState = {
          topCollapsed: topEl?.classList.contains('collapsed') || false,
          sidebarCollapsed: sidebarEl?.classList.contains('abaixada') || false,
          panelCollapsed: panelEl?.classList.contains('abaixado') || false
        };
      }

      document.querySelector('.top-controls')?.classList.add('collapsed');
      document.getElementById('sidebar')?.classList.add('abaixada');
      document.getElementById('bottom-panel')?.classList.add('abaixado');
    });

    // Restore previously saved UI states after moving the map
    this.mapManager.on('moveend', () => {
      document.documentElement.classList.remove('map-moving');
      const topEl = document.querySelector('.top-controls');
      const sidebarEl = document.getElementById('sidebar');
      const panelEl = document.getElementById('bottom-panel');

      if (this._savedUIState) {
        if (this._savedUIState.topCollapsed) topEl?.classList.add('collapsed'); else topEl?.classList.remove('collapsed');
        if (this._savedUIState.sidebarCollapsed) sidebarEl?.classList.add('abaixada'); else sidebarEl?.classList.remove('abaixada');
        if (this._savedUIState.panelCollapsed) panelEl?.classList.add('abaixado'); else panelEl?.classList.remove('abaixado');
        this._savedUIState = null;
      }
    });

    // Previsão de chegada nos popups das paradas: busca ao abrir e reatualiza
    // no mesmo ciclo (~10s) enquanto o popup estiver aberto; para ao fechar.
    this.mapManager.on('popupopen', (e) => {
      const el = e.popup?.getElement?.();
      const container = el ? el.querySelector('.stop-arrivals') : null;
      if (!container) return; // não é um popup de parada
      const stopId = container.getAttribute('data-stop-id');
      const pinBtn = el.querySelector('.stop-pin-btn');
      this._openStopPopup = e.popup;
      this._openStopId = stopId;
      // Preserva a linha do marcador clicado para reconstruir o popup mantendo
      // o data-line-code correto do botão de fixar.
      this._openStopLineCode = pinBtn ? (pinBtn.getAttribute('data-line-code') || '') : '';
      // Busca imediata ao abrir; os refreshes seguintes vêm do tick() global
      // (startAutoUpdate), mantendo o popup em sincronia com os demais reloads.
      this._populateStopArrivals(stopId);
    });

    // Cliques nas camadas da GPU (paradas/ônibus) abrem os popups
    this.mapManager.on('stopclick', ({ stopId, lineCode }) => this.openStopPopup(stopId, lineCode));
    this.mapManager.on('busclick', ({ id }) => this.openBusPopup(id));

    this.mapManager.on('popupclose', (e) => {
      if (e.popup === this._openBusPopup) {
        this._openBusPopup = null;
        this._openBusId = null;
      }
      if (e.popup !== this._openStopPopup) return;
      this._openStopPopup = null;
      this._openStopId = null;
      this._openStopLineCode = '';
    });

    // Sidebar drag handle
    const sidebar = document.getElementById('sidebar');
    const dragHandle = document.getElementById('sidebar-drag-handle');
    let dragStartX = null;
    let dragging = false;

    function onDragStart(e) {
      dragging = true;
      dragStartX = e.touches ? e.touches[0].clientX : e.clientX;
    }

    function onDragMove(e) {
      if (!dragging) return;
      const currentX = e.touches ? e.touches[0].clientX : e.clientX;
      // Arrastar da borda esquerda para a direita (>40px) abre a sidebar colapsada.
      if ((currentX - dragStartX) > 40) {
        if (sidebar) sidebar.classList.remove('collapsed');
        dragging = false;
      }
    }

    function onDragEnd() {
      dragging = false;
      dragStartX = null;
    }

    dragHandle.addEventListener('mousedown', onDragStart);
    document.addEventListener('mousemove', onDragMove);
    document.addEventListener('mouseup', onDragEnd);

    // passive: os handlers só leem coordenadas (nunca preventDefault), então
    // marcá-los como passivos deixa o Chrome-Android iniciar o pan do mapa sem
    // esperar o JS — remove o input lag no arrasto sobre o mapa.
    dragHandle.addEventListener('touchstart', onDragStart, { passive: true });
    document.addEventListener('touchmove', onDragMove, { passive: true });
    document.addEventListener('touchend', onDragEnd, { passive: true });

    const lastUpdate = document.getElementById('last-update');
    if (lastUpdate) lastUpdate.textContent = `Atualizado às ${formatTimeLocale()}`;
  }

  setupTheme() {
    const savedTheme = localStorage.getItem('theme') || 'dark';
    document.body.setAttribute('data-color-scheme', savedTheme);

    const themeIcon = document.querySelector('.theme-icon');
    // if (themeIcon) themeIcon.textContent = savedTheme === 'dark' ? '☀️' : '🌙';
    if (themeIcon) themeIcon.innerHTML = savedTheme === 'dark' ? '<i class="ri-sun-fill"></i>' : '<i class="ri-moon-fill"></i>';

    this.updateStats();
  }

  renderBusLines() {
    const container = document.getElementById('bus-lines-container');
    if (!container) return;

    container.innerHTML = '';

    this.busLines.forEach(line => {
      // <label> como raiz: clique/toque em qualquer ponto do item alterna o
      // checkbox nativamente (mouse, toque e teclado), sem risco de alternar
      // duas vezes e sem handler de clique extra.
      const lineItem = document.createElement('label');
      lineItem.className = 'bus-line-item';
      lineItem.innerHTML = renderBusLineItemHtml(line);
      container.appendChild(lineItem);
    });
  }

  bindEvents() {
    document.getElementById('theme-toggle')?.addEventListener('click', () => {
      const current = document.body.getAttribute('data-color-scheme');
      const newTheme = current === 'dark' ? 'light' : 'dark';
      document.body.setAttribute('data-color-scheme', newTheme);
      localStorage.setItem('theme', newTheme);

      const icon = document.querySelector('.theme-icon');
      if (icon) icon.innerHTML = newTheme === 'dark' ? '<i class="ri-sun-fill"></i>' : '<i class="ri-moon-fill"></i>';

      // Recolore marcadores, rotas e indicadores para o novo tema
      this.refreshThemeColors();

      const themeMessage = newTheme === 'dark' ? 'Tema escuro ativado! <i class="ri-moon-fill"></i>' : 'Tema claro ativado! <i class="ri-sun-fill"></i>';
      this.showToast('success', themeMessage);
    });

    document.getElementById('find-location')?.addEventListener('click', () => {
      this.toggleUserLocation();
    });

    document.getElementById('center-usp')?.addEventListener('click', () => {
      this.mapManager.setView([this.uspLocation.lat, this.uspLocation.lng], 15);
      this.showToast('success', 'Centralizado na USP Butantã! <i class="ri-graduation-cap-fill"></i>');
    });

    // O botão de recolher a sidebar "lateja" até o usuário usá-lo pela
    // primeira vez, para mostrar como tirar o menu da frente do mapa.
    const sidebarToggle = document.getElementById('sidebar-toggle');
    let toggleUsed = false;
    try { toggleUsed = localStorage.getItem('sidebarToggleUsed') === '1'; } catch (e) {}
    if (!toggleUsed) sidebarToggle?.classList.add('hint-pulse');

    sidebarToggle?.addEventListener('click', () => {
        document.getElementById('sidebar')?.classList.toggle('collapsed');
        sidebarToggle.classList.remove('hint-pulse');
        try { localStorage.setItem('sidebarToggleUsed', '1'); } catch (e) {}
    });
    
    document.getElementById('panel-toggle')?.addEventListener('click', () => {
        const panel = document.getElementById('bottom-panel');
        panel?.classList.toggle('collapsed');
        // Ao abrir o painel: redesenha a linha tracejada e atualiza a previsão
        if (panel && !panel.classList.contains('collapsed')) {
          this.updateNearestStopInfo({ forceFetch: true });
        } else {
          this.updateNearestStopLine();
        }
    });

    document.getElementById('select-all-btn')?.addEventListener('click', () => {
      document.querySelectorAll('input[data-line]').forEach(checkbox => {
        checkbox.checked = true;
        this.toggleBusLine(checkbox.dataset.line, true);
      });
      // this.showToast('success', 'Todas as linhas selecionadas! 🚌');
    });

    document.getElementById('select-none-btn')?.addEventListener('click', () => {
      document.querySelectorAll('input[data-line]').forEach(checkbox => {
        checkbox.checked = false;
        this.toggleBusLine(checkbox.dataset.line, false);
      });
      // this.showToast('success', 'Todas as linhas desmarcadas');
    });

    document.getElementById('select-weekday-btn')?.addEventListener('click', () => {
      // Dias úteis: linhas de horário fixo (não-24h)
      this.applyLineGroup(['8082', '8083', '8084', '8085', '8086', '177H', '701U', '702U', '809U', '7181', '7411', '7725']);
    });

    document.getElementById('select-weekend-btn')?.addEventListener('click', () => {
      // Fim de semana: circulares 24 horas
      this.applyLineGroup(['8012', '8022', '8086']);
    });

    document.addEventListener('change', (e) => {
      if (e.target.matches && e.target.matches('input[data-line]')) {
        this.toggleBusLine(e.target.dataset.line, e.target.checked);
      }
    });

    // Delegação de eventos: botão "Fixar parada" nos popups das paradas
    document.addEventListener('click', (e) => {
      const btn = e.target.closest && e.target.closest('.stop-pin-btn');
      if (btn) {
        this.togglePinnedStop(btn.dataset.stopId, btn.dataset.lineCode);
      }
      const linesBtn = e.target.closest && e.target.closest('.stop-lines-btn');
      if (linesBtn) this.showOnlyStopLines(linesBtn.dataset.stopId);
      const shareBtn = e.target.closest && e.target.closest('.stop-share-btn');
      if (shareBtn) this.shareStop(shareBtn.dataset.stopId);
    });

    document.getElementById('close-error')?.addEventListener('click', () => {
      document.getElementById('error-toast')?.classList.add('hidden');
    });

    document.getElementById('close-success')?.addEventListener('click', () => {
      document.getElementById('success-toast')?.classList.add('hidden');
    });
  }

  // Liga/desliga o rastreamento contínuo da localização do usuário
  async toggleUserLocation() {
    if (this.locationTracking) {
      this.stopLocationTracking();
      this.showToast('success', 'Rastreamento desativado');
      return;
    }
    await this.startLocationTracking();
  }

  async startLocationTracking() {
    if (!navigator.geolocation) {
      this.showToast('error', 'Geolocalização não suportada pelo navegador');
      return;
    }

    // Primeira leitura: centraliza o mapa no usuário
    const success = await this.updateUserLocation({ center: true });
    if (!success) return; // erro já tratado em updateUserLocation

    this.locationTracking = true;
    this.updateLocationButtonState(true);
    this.showToast('success', 'Rastreamento ativado! <i class="ri-navigation-fill"></i>');
    // As atualizações periódicas vêm do tick() global (startAutoUpdate),
    // sincronizadas com os demais reloads a cada 10s.
  }

  stopLocationTracking() {
    this.locationTracking = false;
    this.updateLocationButtonState(false);
    // Esquece a última posição: remove o pin, a linha tracejada até a parada e
    // volta a stat/aviso de chegada para "Ative a localização"
    this.mapManager.removeMarker('user-location');
    this.userLocationMarker = null;
    this.userLocation = null;
    this.updateNearestStopInfo();
    this.updateArrivalAlert(null);
  }

  updateLocationButtonState(active) {
    const button = document.getElementById('find-location');
    if (!button) return;
    button.classList.toggle('tracking-active', active);
    button.innerHTML = active
      ? '<span><i class="ri-navigation-fill"></i></span><span class="btn-text">Rastreando...</span>'
      : '<span><i class="ri-map-pin-fill"></i></span><span class="btn-text">Minha Localização</span>';
  }

  // Atualiza o marcador do usuário. Retorna true em caso de sucesso.
  // `center: true` também move a visão do mapa (usado na ativação manual).
  async updateUserLocation({ center = false } = {}) {
    // maximumAge baixo para que as leituras do rastreamento sejam frescas
    const options = { enableHighAccuracy: true, timeout: 10000, maximumAge: 10000 };

    try {
      const position = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, options);
      });

      // Rastreamento desligado enquanto a leitura estava em andamento: descarta
      if (!center && !this.locationTracking) return false;

      const { latitude, longitude, accuracy } = position.coords;

      if (!isValidCoordinate(latitude, longitude)) {
        throw new Error('Coordenadas inválidas recebidas');
      }

      if (this.userLocationMarker) this.mapManager.removeMarker('user-location');

      this.userLocationMarker = this.mapManager.addMarker('user-location', latitude, longitude, {
        iconHtml: userLocationMarkerHtml(),
        iconSize: [20, 20],
        iconAnchor: [10, 10],
        popupHtml: userLocationPopupHtml(latitude, longitude, accuracy)
      });

      if (center) {
        const zoom = calculateOptimalZoom(accuracy);
        this.mapManager.setView([latitude, longitude], zoom);

        const accuracyText = accuracy < 50 ? 'Alta precisão' : accuracy < 200 ? 'Boa precisão' : 'Precisão aproximada';
        this.showToast('success', `Te achei! ${accuracyText}! <i class="ri-map-pin-fill"></i>`);
      }
      console.log(`🎯 Localização obtida: ${latitude.toFixed(6)}, ${longitude.toFixed(6)} (±${Math.round(accuracy)}m)`);
      this.userLocation = { lat: latitude, lng: longitude };
      this.updateNearestStopInfo();
      return true;
    } catch (error) {
      let errorMessage = 'Erro ao obter localização <i class="ri-map-pin-fill"></i>';
      if (error && error.code) {
        switch (error.code) {
          case 1:
            errorMessage = 'Permissão negada para geolocalização';
            break;
          case 2:
            errorMessage = 'Localização indisponível';
            break;
          case 3:
            errorMessage = 'Timeout ao obter localização';
            break;
          default:
            errorMessage = `Erro na localização: ${error.message}`;
        }
      }

      // Permissão revogada/negada: desliga o rastreamento. Erros transitórios
      // (timeout/indisponível) durante o rastreamento só são logados para não
      // spammear toasts a cada 15s.
      if (error && error.code === 1) {
        this.stopLocationTracking();
        this.showToast('error', errorMessage);
      } else if (center) {
        this.showToast('error', errorMessage);
      } else {
        console.warn('⚠️ Falha transitória ao atualizar localização:', errorMessage);
      }
      console.error('❌ Erro geolocalização:', error);
      return false;
    }
  }

  async checkStatus() {
    try {
      const response = await fetch('/api/status');
      const data = await response.json();
      this.authenticated = !!data.authenticated;

      const status = document.getElementById('connection-status');
      if (status) {
        status.className = `status status--${this.authenticated ? 'success' : 'warning'}`;
        status.textContent = this.authenticated ? 'Conectado' : 'Conectando...';
      }
    } catch (error) {
      console.error('Erro ao verificar status:', error);
      this.updateConnectionStatus('error', 'Erro de conexão');
    }
  }

  // Busca as posições de todas as linhas monitoradas em UMA única chamada
  // ao proxy (que por sua vez faz no máximo 1 chamada upstream /Posicao por
  // janela de cache). Retorna um mapa { lineCode: [buses] }.
  async fetchAllPositions() {
    const response = await fetch(`${this.apiConfig.baseUrl}/positions`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();

    const byLine = {};
    for (const line of data.lines || []) {
      const code = (line.c || '').split('-')[0];
      if (!code) continue;
      if (!byLine[code]) byLine[code] = [];
      for (const v of line.vs || []) {
        byLine[code].push({ ...v, sl: line.sl, lineId: line.cl });
      }
    }
    return { hr: data.hr, byLine };
  }

  async preloadBusPositions() {
  console.log('🔄 Pré-carregando posições dos ônibus...');
  try {
    const { byLine } = await this.fetchAllPositions();

    // Armazena as posições sem criar markers
    for (const [lineCode, buses] of Object.entries(byLine)) {
      buses.forEach(bus => {
        const busId = `${lineCode}-${bus.p}`;
        this.busPositions.set(busId, {
          lat: bus.py,
          lng: bus.px,
          timestamp: Date.now()
        });
      });
      console.log(`✅ Posições pré-carregadas para linha ${lineCode}: ${buses.length} ônibus`);
    }
  } catch (error) {
    console.log('⚠️ Falha ao pré-carregar posições:', error.message);
  }
  console.log('🎯 Pré-carregamento concluído');
  }

  // A PARTIR DAQUI AS CANÔNICAS

  async fetchBusPositions(lineCode) {
    try {
      console.log(`🔍 Buscando posições da linha: ${lineCode}`);
      const response = await fetch(`${this.apiConfig.baseUrl}/lines/${lineCode}/positions`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      console.log(`✅ Dados recebidos para ${lineCode}:`, data);

      let buses = [];
      if (Array.isArray(data.buses)) buses = data.buses;
      else if (Array.isArray(data.vs)) buses = data.vs;

      try {
        this.updateBusMarkers(lineCode, buses);
      } catch (err) {
        console.error('Erro ao atualizar marcadores:', err);
      }

      return { ...data, buses };
    } catch (error) {
      console.error(`❌ Erro ao buscar posições da linha ${lineCode}:`, error);
      this.showNotification ? this.showNotification(`Erro ao carregar linha ${lineCode}: ${error.message}`, 'error') : this.showToast('error', `Erro ao carregar linha ${lineCode}`);
      return { buses: [], error: error.message };
    }
  }

  // Fixa/desafixa uma parada como referência para a linha tracejada e a
  // previsão de chegada (ativado pelo botão no popup da parada)
  togglePinnedStop(stopId, lineCode) {
    const stop = stopCoords[stopId];
    if (!stop) return;

    if (this.pinnedStop && this.pinnedStop.id === stopId) {
      this.pinnedStop = null;
      this.showToast('success', 'Parada desafixada');
    } else {
      this.pinnedStop = { id: stopId, name: stop.name, lat: stop.lat, lon: stop.lon, lineCode };
      this.showToast('success', `Parada fixada: ${stop.name} <i class="ri-pushpin-fill"></i>`);
    }

    this.refreshStopPopups();
    this.updateNearestStopInfo({ forceFetch: true });
  }

  // Atualiza o conteúdo dos popups das paradas para refletir o estado de fixação
  // Só existe o popup de parada aberto (as paradas não têm popups próprios):
  // reconstrói-o para refletir o estado de fixação.
  refreshStopPopups() {
    if (this._openStopId) this._populateStopArrivals(this._openStopId);
  }

  // Busca e injeta a previsão de chegada no popup de parada aberto, apenas para
  // as linhas ativas que atendem esta parada (a união das linhas selecionadas —
  // independente de qual marcador sobreposto foi clicado). Chamado ao abrir o
  // popup e a cada ciclo enquanto ele permanecer aberto.
  async _populateStopArrivals(stopId) {
    const popup = this._openStopPopup;
    if (!popup || this._openStopId !== stopId) return;

    // Reconstrói o conteúdo do popup com a previsão embutida e usa setContent
    // (setHTML do MapLibre): o conteúdo é definido a partir dessa string, então
    // escrever direto no .stop-arrivals do DOM seria revertido no próximo update.
    const writeArrivals = (arrivalsHtml) => {
      if (this._openStopPopup !== popup || this._openStopId !== stopId) return;
      const stop = stopCoords[stopId];
      if (!stop) return;
      const pinned = this.pinnedStop?.id === stopId;
      popup.setContent(stopPopupHtml(stop, stopId, pinned, this._openStopLineCode, arrivalsHtml));
    };

    const servingCodes = [...this.activeBusLines]
      .filter((code) => (lineStops[code] || []).includes(stopId));

    if (servingCodes.length === 0) {
      writeArrivals(stopArrivalsHtml(null, [], this.busLines));
      return;
    }

    try {
      const response = await fetch(`${this.apiConfig.baseUrl}/stops/${stopId}/arrivals?lines=${servingCodes.join(',')}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      writeArrivals(stopArrivalsHtml(payload, servingCodes, this.busLines));
    } catch (error) {
      console.warn('⚠️ Falha ao buscar previsão do popup da parada:', error.message);
      writeArrivals(stopArrivalsHtml({ success: false }, servingCodes, this.busLines));
    }
  }

  // Encontra a parada mais próxima da localização do usuário, considerando
  // apenas as paradas das linhas ativas. Sem linhas ativas, retorna null.
  findNearestStop(userLat, userLng) {
    if (this.activeBusLines.size === 0) return null;

    let stopIds = [];
    for (const code of this.activeBusLines) {
      stopIds.push(...(lineStops[code] || []));
    }
    if (stopIds.length === 0) return null;

    let best = null;
    let bestDist = Infinity;
    for (const id of stopIds) {
      const stop = stopCoords[id];
      if (!stop || !isFinite(stop.lat) || !isFinite(stop.lon)) continue;
      const d = distanceMeters(userLat, userLng, stop.lat, stop.lon);
      if (d < bestDist) {
        bestDist = d;
        best = { id, name: stop.name, lat: stop.lat, lon: stop.lon, distance: d };
      }
    }
    return best;
  }

  // Atualiza a stat de "chegada na parada mais próxima" e a linha tracejada.
  // A previsão é buscada no máximo 1x/minuto (ou quando a parada muda),
  // exceto com forceFetch.
  async updateNearestStopInfo({ forceFetch = false } = {}) {
    const labelEl = document.getElementById('nearest-stop-label');
    const valueEl = document.getElementById('nearest-arrival');
    if (!labelEl || !valueEl) return;

    if (!this.userLocation) {
      this._nearestStop = null;
      this._nearestArrivals = null;
      labelEl.textContent = 'Parada mais próxima';
      labelEl.title = '';
      valueEl.textContent = 'Ative a localização';
      this.updateNearestStopLine();
      return;
    }

    // Se a parada fixada pertence a uma linha que foi desativada, desafixa
    if (this.pinnedStop && !this.activeBusLines.has(this.pinnedStop.lineCode)) {
      this.pinnedStop = null;
      this.refreshStopPopups();
    }

    // Sem linhas selecionadas não há parada de referência: reseta a stat
    // e remove a linha tracejada
    if (this.activeBusLines.size === 0) {
      this._nearestStop = null;
      this._nearestArrivals = null;
      labelEl.textContent = 'Parada mais próxima';
      labelEl.title = '';
      valueEl.textContent = 'Selecione uma linha';
      this.updateNearestStopLine();
      return;
    }

    // A parada de referência é a fixada pelo usuário, se houver; caso
    // contrário, a mais próxima entre as paradas das linhas ativas
    const stop = this.pinnedStop
      ? { ...this.pinnedStop, distance: distanceMeters(this.userLocation.lat, this.userLocation.lng, this.pinnedStop.lat, this.pinnedStop.lon) }
      : this.findNearestStop(this.userLocation.lat, this.userLocation.lng);
    const stopChanged = !this._nearestStop || !stop || this._nearestStop.id !== stop.id;
    this._nearestStop = stop;
    // Não exibir previsão da parada anterior; e se a parada fixada mudou de
    // ID mas o fetch anterior era para outro cp, força nova busca
    if (stopChanged) this._nearestArrivals = null;
    this.updateNearestStopLine();

    if (!stop) {
      labelEl.textContent = 'Parada mais próxima';
      labelEl.title = '';
      valueEl.textContent = '—';
      return;
    }

    const pinIcon = this.pinnedStop ? '<i class="ri-pushpin-fill"></i> ' : '';
    labelEl.innerHTML = `${pinIcon}${stop.name}`;
    labelEl.title = `${this.pinnedStop ? 'Parada fixada · ' : ''}${stop.name} · ${Math.round(stop.distance)} m`;

    // Com o aviso de chegada ligado a previsão precisa ser mais fresca
    const isStale = Date.now() - this._lastArrivalsFetch > (this._alertEnabled ? 20000 : 60000);
    if (forceFetch || stopChanged || isStale || !this._nearestArrivals) {
      this._lastArrivalsFetch = Date.now();
      try {
        // Consulta apenas as linhas ativas que de fato atendem esta parada —
        // o proxy usa GET /Previsao?codigoParada&codigoLinha para cada uma,
        // que é o endpoint que inclui as previsões dos circulares
        const servingLines = [...this.activeBusLines]
          .filter(code => (lineStops[code] || []).includes(stop.id));
        const query = servingLines.length > 0 ? `?lines=${servingLines.join(',')}` : '';
        const response = await fetch(`${this.apiConfig.baseUrl}/stops/${stop.id}/arrivals${query}`);
        if (!response.ok) {
          // 404 = o proxy em execução não tem este endpoint (processo antigo)
          if (response.status === 404) throw new Error('404');
          throw new Error(`HTTP ${response.status}`);
        }
        this._nearestArrivals = await response.json();
      } catch (error) {
        console.warn('⚠️ Falha ao buscar previsão da parada:', error.message);
        valueEl.textContent = error.message === '404' ? 'reinicie o proxy' : 'indisponível';
        return;
      }
    }
    this.renderNearestArrival();
  }

  // Renderiza a menor previsão de chegada (filtrada pelas linhas ativas,
  // quando houver) usando o horário de referência hr da própria API.
  renderNearestArrival() {
    const valueEl = document.getElementById('nearest-arrival');
    if (!valueEl) return;
    const data = this._nearestArrivals;
    if (!data) { valueEl.textContent = '—'; this.updateArrivalAlert(null); return; }

    let lines = Array.isArray(data.lines) ? data.lines : [];
    // Mostra apenas as linhas ativas: a resposta já vem filtrada pelo proxy
    // (modo ?lines=), mas o filtro local cobre o modo agregado
    if (this.activeBusLines.size > 0) {
      lines = lines.filter(l => this.activeBusLines.has((l.c || '').split('-')[0]));
    }

    let best = null;
    for (const line of lines) {
      for (const v of line.veiculos || []) {
        const mins = minutesBetweenTimes(data.hr, v.t);
        if (mins === null) continue;
        if (!best || mins < best.mins) best = { mins, line: line.c, a: v.a, p: v.p, t: v.t };
      }
    }

    let busText;
    if (!best) busText = 'sem previsão';
    else if (best.mins <= 0) busText = `chegando · ${best.line}`;
    else busText = `${best.mins} min · ${best.line}`;

    // Caminhada até a parada: distância em linha reta × 1,3 (ruas não são
    // retas), a ~80 m/min. Compara com a previsão do ônibus mais próximo.
    let walkHtml = '';
    const stop = this._nearestStop;
    // Acima de 2 km a pé a estimativa deixa de fazer sentido: não mostra
    if (stop && isFinite(stop.distance) && stop.distance * 1.3 <= 2000) {
      const meters = Math.round(stop.distance * 1.3 / 10) * 10;
      const walkMin = Math.max(1, Math.ceil(meters / 80));
      const distText = meters >= 1000 ? `${(meters / 1000).toFixed(1).replace('.', ',')} km` : `${meters} m`;
      let verdict = '';
      if (best) {
        if (walkMin < best.mins) verdict = '<span class="walk-ok">dá tempo</span>';
        else if (walkMin === best.mins) verdict = '<span class="walk-run">corre!</span>';
        else verdict = '<span class="walk-late">não dá tempo</span>';
      }
      walkHtml = `<div class="walk-info"><i class="ri-walk-line"></i> ${distText} · ${walkMin} min${verdict ? ' · ' + verdict : ''}</div>`;
    }
    valueEl.innerHTML = `<div>${busText}</div>${walkHtml}`;

    this.updateArrivalAlert(best);
  }

  // ---- Aviso de chegada ----------------------------------------------------
  // Quando ativado, avisa (notificação + vibração) uma vez por ônibus quando a
  // previsão para a parada de referência (fixada ou mais próxima) chega a
  // ARRIVAL_ALERT_MIN minutos. Funciona com o site aberto (inclusive em outra aba).
  setupArrivalAlert() {
    const btn = document.getElementById('arrival-alert');
    if (!btn) return;
    try { this._alertEnabled = localStorage.getItem('arrivalAlert') === '1'; } catch (e) { this._alertEnabled = false; }
    this._alertedKeys = new Set();
    btn.addEventListener('click', async () => {
      if (!this._alertEnabled && 'Notification' in window && Notification.permission === 'default') {
        try { await Notification.requestPermission(); } catch (e) {}
      }
      this._alertEnabled = !this._alertEnabled;
      try { localStorage.setItem('arrivalAlert', this._alertEnabled ? '1' : '0'); } catch (e) {}
      this.showToast('success', this._alertEnabled
        ? `Aviso ativado: te aviso quando o ônibus estiver a ${ARRIVAL_ALERT_MIN} min <i class="ri-notification-3-fill"></i>`
        : 'Aviso desativado');
      if (this._alertEnabled) this.updateNearestStopInfo({ forceFetch: true });
      else this.updateArrivalAlert(null);
    });
    this.updateArrivalAlert(null);
  }

  updateArrivalAlert(best) {
    const btn = document.getElementById('arrival-alert');
    const valueEl = document.getElementById('arrival-alert-value');
    if (!btn || !valueEl) return;
    btn.classList.toggle('active', !!this._alertEnabled);
    btn.classList.remove('arriving');
    btn.setAttribute('aria-pressed', this._alertEnabled ? 'true' : 'false');
    if (!this._alertEnabled) { valueEl.textContent = 'Toque para ativar'; return; }
    if (!this.userLocation || !this._nearestStop) { valueEl.textContent = 'Ative a localização'; return; }
    if (!best) { valueEl.textContent = `Ativo · ${ARRIVAL_ALERT_MIN} min`; return; }

    if (best.mins <= ARRIVAL_ALERT_MIN) {
      btn.classList.add('arriving');
      valueEl.textContent = best.mins <= 0 ? `Chegando! ${best.line}` : `${best.line} a ${best.mins} min!`;
      const key = `${this._nearestStop.id}|${best.line}|${best.p || best.t}`;
      if (!this._alertedKeys.has(key)) {
        this._alertedKeys.add(key);
        this.fireArrivalAlert(best);
      }
    } else {
      valueEl.textContent = `Ativo · ${ARRIVAL_ALERT_MIN} min`;
    }
  }

  fireArrivalAlert(best) {
    const stopName = this._nearestStop?.name || 'sua parada';
    const body = best.mins <= 0
      ? `${best.line} está chegando em ${stopName}`
      : `${best.line} chega em ${stopName} em ${best.mins} min`;
    try { navigator.vibrate?.([200, 100, 200]); } catch (e) {}
    this.showToast('success', `<i class="ri-bus-fill"></i> ${body}`);
    if ('Notification' in window && Notification.permission === 'granted') {
      const opts = { body, icon: '/icons/icon-256.png', tag: `arrival-${best.line}`, renotify: true };
      // Em PWAs/Android a notificação precisa vir do service worker
      navigator.serviceWorker?.ready
        .then((reg) => reg.showNotification('Ônibus chegando', opts))
        .catch(() => { try { new Notification('Ônibus chegando', opts); } catch (e) {} });
    }
  }

  // Linha tracejada entre o pin do usuário e a parada mais próxima.
  // Só é desenhada enquanto o painel "Estatísticas em Tempo Real" está aberto.
  updateNearestStopLine() {
    const lineId = 'user-nearest-stop';
    const panel = document.getElementById('bottom-panel');
    const panelOpen = !!panel && !panel.classList.contains('collapsed');

    if (panelOpen && this.userLocation && this._nearestStop) {
      // Parada fixada usa a cor da própria linha; a automática usa teal
      let color = getThemeAwareColor('#21808d');
      if (this.pinnedStop) {
        const lineConfig = this.busLines.find(l => l.code === this.pinnedStop.lineCode);
        if (lineConfig) color = getThemeAwareColor(lineConfig.color);
      }

      this.mapManager.addPolyline(lineId, [
        [this.userLocation.lat, this.userLocation.lng],
        [this._nearestStop.lat, this._nearestStop.lon]
      ], {
        dashArray: '6 8',
        color,
        weight: 3,
        opacity: 0.9,
        className: 'nearest-stop-line'
      });
    } else {
      this.mapManager.removePolyline(lineId);
    }
  }

  // Segmentos (com bearings pré-computados) de todos os shapes da linha,
  // usados para alinhar a rotação do marcador à via. Construído uma vez por linha.
  getShapeSegments(lineCode) {
    if (!this._shapeSegments.has(lineCode)) {
      const matchingIds = routeShapes[lineCode] || [];
      // Mesma lógica de segurança do toggleBusLine: inclui ids que contenham o código
      for (const sid of this.shapeCache.keys()) {
        if (!matchingIds.includes(sid) && (sid.startsWith(lineCode) || sid.includes(lineCode))) {
          matchingIds.push(sid);
        }
      }
      const latlngs = matchingIds.map(sid => this.shapeCache.get(sid)).filter(Boolean);
      this._shapeSegments.set(lineCode, buildShapeSegments(latlngs));
    }
    return this._shapeSegments.get(lineCode);
  }

  updateBusMarkers(lineCode, buses) {
    const lineConfig = this.busLines.find(line => line.code === lineCode);
    if (!lineConfig) return;

    const seen = new Set();
    buses.forEach(bus => {
      const busId = `${lineCode}-${bus.p}`;
      seen.add(busId);

      // 1) Bearing pelo movimento (também atualiza o histórico de posições)
      const movementBearing = calculateBusDirection(this.busPositions, busId, bus.py, bus.px);

      // 2) Tenta alinhar ao shape: usa a tangente do segmento mais próximo,
      //    desambiguando o sentido pelo bearing do movimento. Se o ônibus
      //    estiver longe de qualquer shape (garagem/desvio), usa o movimento.
      const shapeBearing = directionFromShapeSegments(
        this.getShapeSegments(lineCode), bus.py, bus.px, movementBearing
      );
      const direction = shapeBearing !== null ? shapeBearing : movementBearing;

      // Guarda a direção final exibida: com o ônibus parado, ela vira a
      // referência da próxima atualização (evita giros espúrios de 180°)
      const stored = this.busPositions.get(busId);
      if (stored) stored.direction = direction;

      this._buses.set(busId, { lineCode, bus, lat: bus.py, lng: bus.px, direction });
    });

    // Remove ônibus desta linha que não aparecem mais na resposta
    for (const [busId, entry] of Array.from(this._buses)) {
      if (entry.lineCode === lineCode && !seen.has(busId)) this._buses.delete(busId);
    }

    this._renderBuses();
  }

  // Envia todos os ônibus para a camada da GPU (gota girada + rótulo) e mantém
  // o popup de ônibus aberto acompanhando o veículo.
  _renderBuses() {
    const isDark = document.body?.getAttribute('data-color-scheme') === 'dark';
    const features = [];
    for (const [busId, e] of this._buses) {
      const lineConfig = this.busLines.find(l => l.code === e.lineCode);
      if (!lineConfig) continue;
      features.push({
        id: busId,
        lat: e.lat,
        lng: e.lng,
        direction: e.direction,
        color: getThemeAwareColor(lineConfig.color),
        label: e.lineCode.split('-')[0].slice(-2),
        labelColor: isDark ? '#000' : '#fff',
        accessible: !!e.bus.a,
      });
    }
    this.mapManager.setBuses(features);

    if (this._openBusPopup && this._openBusId) {
      const e = this._buses.get(this._openBusId);
      if (e) {
        const lineConfig = this.busLines.find(l => l.code === e.lineCode);
        const sentidoInfo = e.bus.sl ? ` (Sentido ${e.bus.sl})` : '';
        this._openBusPopup.setLngLat([e.lng, e.lat]);
        this._openBusPopup.setContent(busPopupHtml(lineConfig, e.lineCode, e.bus, sentidoInfo));
      }
    }

    const totalBuses = document.getElementById('total-buses');
    if (totalBuses) totalBuses.textContent = this._buses.size;
  }

  // Paradas de todas as linhas ativas numa única camada da GPU. Paradas
  // compartilhadas por várias linhas aparecem uma vez só (cor da primeira
  // linha ativa que a atende).
  renderStops() {
    const stops = [];
    const seen = new Set();
    for (const lineCode of this.activeBusLines) {
      const lineConfig = this.busLines.find(line => line.code === lineCode);
      if (!lineConfig) continue;
      const color = getThemeAwareColor(lineConfig.color);
      for (const stopId of lineStops[lineCode] || []) {
        if (seen.has(stopId)) continue;
        const stop = stopCoords[stopId];
        if (!stop || !isFinite(stop.lat) || !isFinite(stop.lon)) continue;
        seen.add(stopId);
        stops.push({ stopId, lat: stop.lat, lng: stop.lon, color, lineCode });
      }
    }
    this.mapManager.setStops(stops);
  }

  openStopPopup(stopId, lineCode) {
    const stop = stopCoords[stopId];
    if (!stop) return;
    this.mapManager.openPopup(stop.lat, stop.lon, stopPopupHtml(stop, stopId, this.pinnedStop?.id === stopId, lineCode));
  }

  openBusPopup(busId) {
    const e = this._buses.get(busId);
    if (!e) return;
    const lineConfig = this.busLines.find(l => l.code === e.lineCode);
    const sentidoInfo = e.bus.sl ? ` (Sentido ${e.bus.sl})` : '';
    const popup = this.mapManager.openPopup(e.lat, e.lng, busPopupHtml(lineConfig, e.lineCode, e.bus, sentidoInfo));
    this._openBusPopup = popup;
    this._openBusId = busId;
  }

  linesServingStop(stopId) {
    return this.busLines.map((l) => l.code).filter((c) => (lineStops[c] || []).includes(stopId));
  }

  // Botão de mapa no popup: deixa ativas só as linhas que passam na parada
  showOnlyStopLines(stopId) {
    const codes = this.linesServingStop(stopId);
    if (codes.length === 0) return;
    this.applyLineGroup(codes);
    if (this._openStopId === stopId) this._populateStopArrivals(stopId);
    this.showToast('success', `Mostrando só ${codes.join(', ')} <i class="ri-map-2-fill"></i>`);
  }

  // Botão de compartilhar: link que abre o site já nesta parada
  async shareStop(stopId) {
    const stop = stopCoords[stopId];
    const url = `${window.location.origin}/?parada=${encodeURIComponent(stopId)}`;
    const title = stop?.name ? `Parada ${stop.name} · Cadê o Circular` : 'Cadê o Circular';
    try {
      if (navigator.share) {
        await navigator.share({ title, url });
        return;
      }
      await navigator.clipboard.writeText(url);
      this.showToast('success', 'Link da parada copiado! <i class="ri-links-line"></i>');
    } catch (e) {
      if (e && e.name === 'AbortError') return; // usuário cancelou o compartilhamento
      this.showToast('error', 'Não foi possível compartilhar o link');
    }
  }

  // Links diretos: ?parada=ID abre a parada (ativando as linhas que passam
  // nela, se nenhuma ativa passar); ?linha=8082,8083 mostra só essas linhas.
  handleDeepLink() {
    const params = new URLSearchParams(window.location.search);
    const linhas = (params.get('linha') || '').split(',').map((c) => c.trim().toUpperCase()).filter(Boolean);
    const parada = (params.get('parada') || '').trim();
    if (!linhas.length && !parada) return;

    const known = new Set(this.busLines.map((l) => l.code));
    const validLines = linhas.filter((c) => known.has(c));
    if (validLines.length) this.applyLineGroup(validLines);

    const stop = parada && stopCoords[parada];
    if (stop) {
      const serving = this.linesServingStop(parada);
      if (!serving.some((c) => this.activeBusLines.has(c))) {
        for (const code of serving) {
          const cb = document.querySelector(`input[data-line="${code}"]`);
          if (cb) cb.checked = true;
          this.toggleBusLine(code, true);
        }
      }
      const lineCode = serving.find((c) => this.activeBusLines.has(c)) || serving[0] || '';
      this.mapManager.setView([stop.lat, stop.lon], 17);
      this.openStopPopup(parada, lineCode);
    }

    // Limpa a URL para um recarregamento não reabrir o link
    try { history.replaceState(null, '', window.location.pathname); } catch (e) {}
  }

  // Linhas escolhidas ficam salvas no navegador e voltam ao reabrir o site
  saveActiveLines() {
    try { localStorage.setItem('activeLines', JSON.stringify([...this.activeBusLines])); } catch (e) {}
  }

  restoreActiveLines() {
    let saved = [];
    try { saved = JSON.parse(localStorage.getItem('activeLines') || '[]'); } catch (e) {}
    if (!Array.isArray(saved)) return;
    for (const code of saved) {
      const checkbox = document.querySelector(`input[data-line="${code}"]`);
      if (!checkbox || this.activeBusLines.has(code)) continue;
      checkbox.checked = true;
      this.toggleBusLine(code, true);
    }
  }

  // Busca de parada pelo nome: lista as que combinam (sem diferenciar
  // acentos/maiúsculas) e, ao escolher, centraliza o mapa e abre o popup.
  setupStopSearch() {
    const input = document.getElementById('stop-search');
    const list = document.getElementById('stop-search-results');
    if (!input || !list) return;
    const norm = (t) => (t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const linesOf = (stopId) => Object.keys(lineStops).filter((c) => (lineStops[c] || []).includes(stopId));
    const index = Object.entries(stopCoords)
      .filter(([id, st]) => st && isFinite(st.lat) && isFinite(st.lon) && linesOf(id).length > 0)
      .map(([id, st]) => ({ id, name: st.name || id, key: norm(st.name), lines: linesOf(id) }));
    const escapeHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const render = () => {
      const q = norm(input.value);
      if (q.length < 2) { list.innerHTML = ''; list.hidden = true; return; }
      const hits = index.filter((it) => it.key.includes(q)).slice(0, 8);
      list.hidden = false;
      list.innerHTML = hits.length === 0
        ? '<li class="stop-search-empty">Nenhuma parada encontrada</li>'
        : hits.map((it) => `<li><button type="button" class="stop-search-item" data-stop-id="${it.id}">
            <span class="stop-search-name">${escapeHtml(it.name)}</span>
            <span class="stop-search-lines">${it.lines.join(' · ')}</span>
          </button></li>`).join('');
    };
    input.addEventListener('input', render);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') list.querySelector('.stop-search-item')?.click();
      if (e.key === 'Escape') { input.value = ''; render(); }
    });
    list.addEventListener('click', (e) => {
      const btn = e.target.closest('.stop-search-item');
      if (!btn) return;
      const stopId = btn.dataset.stopId;
      const stop = stopCoords[stopId];
      if (!stop) return;
      const it = index.find((x) => x.id === stopId);
      const lineCode = it.lines.find((c) => this.activeBusLines.has(c)) || it.lines[0];
      input.value = '';
      render();
      input.blur();
      this.mapManager.setView([stop.lat, stop.lon], 17);
      this.openStopPopup(stopId, lineCode);
    });
  }

  toggleBusLine(lineCode, isActive) {
    if (isActive) {
      this.activeBusLines.add(lineCode);
      this.fetchBusPositions(lineCode);
      this.renderStops();

      try {
        const matchingShapeIds = routeShapes[lineCode] || [];
        // As a safety, also include any shape id that includes the lineCode
        for (const sid of this.shapeCache.keys()) {
          if (!matchingShapeIds.includes(sid) && (sid.startsWith(lineCode) || sid.includes(lineCode))) matchingShapeIds.push(sid);
        }

        matchingShapeIds.forEach((sid, idx) => {
          const latlngs = this.shapeCache.get(sid);
          if (!latlngs || latlngs.length === 0) return;
          const lineConfig = this.busLines.find(l => l.code === lineCode) || { color: '#3388ff' };
          const polyId = `${lineCode}-shape-${sid}-${idx}`;
          this.mapManager.addPolyline(polyId, latlngs, { className: 'map-polyline', color: getThemeAwareColor(lineConfig.color || '#3388ff'), weight: 4, opacity: 0.8, arrows: true });
        });
      } catch (e) {
        console.error('Erro ao desenhar shapes para linha', lineCode, e);
      }

    } else {
      this.activeBusLines.delete(lineCode);
      for (const [busId, e] of Array.from(this._buses)) {
        if (e.lineCode === lineCode) this._buses.delete(busId);
      }
      this._renderBuses();
      this.renderStops();
      this.mapManager.removePolylinesByPrefix(`${lineCode}-shape-`);
    }
    this.saveActiveLines();
    this.updateStats();
    // A troca de linhas ativas muda o conjunto de paradas candidatas e o
    // filtro da previsão — recalcula sem forçar fetch (respeita o rate limit)
    this.updateNearestStopInfo();
  }

  // Atualiza os markers de todas as linhas ativas com uma única chamada
  // ao endpoint agregado do proxy.
  async refreshActiveLines() {
    try {
      const { byLine } = await this.fetchAllPositions();
      for (const lineCode of this.activeBusLines) {
        this.updateBusMarkers(lineCode, byLine[lineCode] || []);
      }
    } catch (error) {
      console.error('❌ Erro ao atualizar posições:', error);
      this.showToast('error', 'Erro ao atualizar posições');
    }
  }

  // Ativa exatamente o grupo de linhas informado (presets "Dias úteis" e "Fim
  // de Semana"): marca as do grupo e desmarca as demais, alternando apenas as
  // que mudam de estado para não recriar marcadores/rotas desnecessariamente.
  applyLineGroup(groupCodes) {
    const group = new Set(groupCodes);
    document.querySelectorAll('input[data-line]').forEach((checkbox) => {
      const code = checkbox.dataset.line;
      const shouldBeActive = group.has(code);
      checkbox.checked = shouldBeActive;
      if (shouldBeActive !== this.activeBusLines.has(code)) {
        this.toggleBusLine(code, shouldBeActive);
      }
    });
  }

  updateStats() {
  const totalBuses = document.getElementById('total-buses');
  const lastUpdate = document.getElementById('last-update');
  
  if (lastUpdate) lastUpdate.textContent = `Atualizado às ${formatTimeLocale()}`;
  
  if (totalBuses) {
    totalBuses.textContent = this._buses.size;
    }
  }

  // Reaplica as cores do tema atual em rotas, paradas, indicadores da
  // sidebar e marcadores de ônibus (chamado ao alternar claro/escuro).
  refreshThemeColors() {
    // Polylines (shapes das rotas)
    for (const [id, poly] of this.mapManager.polylines) {
      const lineCode = id.split('-shape-')[0];
      const lineConfig = this.busLines.find(l => l.code === lineCode);
      if (lineConfig) {
        poly.setStyle({ color: getThemeAwareColor(lineConfig.color || '#3388ff') });
      }
    }

    // Paradas e ônibus (camadas da GPU) com as cores do novo tema
    this.renderStops();
    this._renderBuses();

    // Indicadores de cor na sidebar (preserva o estado dos checkboxes)
    this.renderBusLines();
    document.querySelectorAll('input[data-line]').forEach(checkbox => {
      checkbox.checked = this.activeBusLines.has(checkbox.dataset.line);
    });

    // Linha tracejada usuário → parada também acompanha o tema
    this.updateNearestStopLine();
  }

  updateConnectionStatus(status, message) {
    const statusElement = document.getElementById('connection-status');
    if (statusElement) {
      statusElement.className = `status status--${status}`;
      statusElement.textContent = message;
    }
  }

  showToast(type, message) {
    const toast = document.getElementById(`${type}-toast`);
    const messageElement = document.getElementById(type === 'error' ? 'toast-message' : 'success-message');
    if (toast && messageElement) {
      messageElement.innerHTML = message;
      toast.classList.remove('hidden');
      toast.classList.add('visible');
      clearTimeout(toast._hideTimeout);
      toast._hideTimeout = setTimeout(() => { toast.classList.remove('visible'); toast.classList.add('hidden'); }, 2000);
    }
  }

  hideLoadingOverlay() {
  const overlay = document.getElementById('loading-overlay');
  if (overlay) {
    const message = overlay.querySelector('.loading-text');
    if (message) message.textContent = 'Finalizando carregamento...';
    
    setTimeout(() => {
      overlay.classList.add('hidden');
      }, 1500);
    }
  }

  startAutoUpdate() {
    const tick = async () => {
      this.checkStatus();
      if (this.authenticated && this.activeBusLines.size > 0) {
        await this.refreshActiveLines();
      }
      this.updateNearestStopInfo();
      // Previsão do popup de parada aberto e posição do usuário (se o
      // rastreamento estiver ativo) entram no MESMO ciclo — assim posições,
      // previsões (barra inferior e popup) e localização recarregam juntas.
      if (this._openStopId) this._populateStopArrivals(this._openStopId);
      if (this.locationTracking) this.updateUserLocation({ center: false });
    };

    const scheduleNext = () => {
      this._nextUpdateAt = Date.now() + this.apiConfig.updateInterval;
    };

    scheduleNext();
    this._updateTimer = setInterval(() => {
      tick();
      scheduleNext();
    }, this.apiConfig.updateInterval);

    this.startRefreshProgress();

    // Pausa as atualizações quando a aba fica em segundo plano e retoma
    // (com um refresh imediato) quando o usuário volta
    this._visibilityHandler = () => {
      if (document.hidden) {
        clearInterval(this._updateTimer);
        this._updateTimer = null;
        this._nextUpdateAt = null;
      } else if (!this._updateTimer) {
        // tick() já reatualiza posições, previsões (barra + popup) e localização
        // no mesmo ciclo — não há timers separados para religar.
        tick();
        scheduleNext();
        this._updateTimer = setInterval(() => {
          tick();
          scheduleNext();
        }, this.apiConfig.updateInterval);
      }
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);
  }

  // Barra de progresso do tempo restante até o próximo refresh dos ônibus
  startRefreshProgress() {
    const bar = document.getElementById('refresh-progress-bar');
    const container = document.getElementById('refresh-progress');
    if (!bar) return;

    if (this._progressTimer) clearInterval(this._progressTimer);
    this._progressTimer = setInterval(() => {
      if (!this._nextUpdateAt) {
        bar.style.transform = 'scaleX(0)';
        if (container) container.title = 'Atualização pausada (aba em segundo plano)';
        return;
      }
      const remaining = Math.max(0, this._nextUpdateAt - Date.now());
      const pct = Math.min(100, (remaining / this.apiConfig.updateInterval) * 100);
      // scaleX é composto pela GPU; width forçaria layout+paint a cada tick,
      // mesmo com o mapa parado. Intervalo de 250ms (visualmente idêntico p/ 10s).
      bar.style.transform = `scaleX(${(pct / 100).toFixed(3)})`;
      if (container) container.title = `Próxima atualização em ${Math.ceil(remaining / 1000)}s`;
    }, 250);
  }

  // shapes are provided via imported `shapesData` and `routeShapes`

}
