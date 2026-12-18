"use client";

import "leaflet/dist/leaflet.css";
import { clsx } from "clsx";
import L from "leaflet";
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  Mail,
  MapPin,
  Navigation,
  Plus,
  RotateCcw,
  Route,
  Sparkles,
  Trash2,
  Users,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Supercluster from "supercluster";
import { Badge, Button, Card, inputCls, type BadgeTone } from "@/components/ui";
import type { CsAccount, CsHealthBucket } from "@/lib/cs-portfolio";
import type { FieldVisitBrief } from "@/lib/field-visit";
import {
  STATE_BY_CODE,
  googleMapsRouteUrl,
  milesBetween,
  stateCodeFromGeoName,
} from "@/lib/us-geo";

const US_CENTER: [number, number] = [38.5, -96.5];
const US_ZOOM = 4;
const MAX_VISIT_STOPS = 10;

const LIGHT_TILES = "https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png";
const DARK_TILES = "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png";
const TILE_ATTR = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>';

const TEAM_RECIPIENTS = [
  { label: "Nick Salazar", email: "nick@silentwitness.ai" },
  { label: "Chris Sanz", email: "chris@silentwitness.ai" },
  { label: "Saif Altimimi", email: "saif@silentwitness.ai" },
  { label: "Alex Qoqazeh", email: "alex@silentwitness.ai" },
];

function healthColor(bucket: CsHealthBucket): string {
  if (bucket === "healthy") return "#12a05e";
  if (bucket === "attention" || bucket === "insufficient") return "#ca8a04";
  if (bucket === "risk") return "#d92d20";
  if (bucket === "paused") return "#7c3aed";
  return "#5e6780";
}

function healthTone(bucket: CsHealthBucket): BadgeTone {
  if (bucket === "healthy") return "green";
  if (bucket === "attention" || bucket === "insufficient") return "yellow";
  if (bucket === "risk") return "red";
  if (bucket === "paused") return "violet";
  return "default";
}

function healthLabel(bucket: CsHealthBucket): string {
  if (bucket === "healthy") return "Healthy";
  if (bucket === "attention") return "Needs attention";
  if (bucket === "insufficient") return "Insufficient";
  if (bucket === "risk") return "At risk";
  if (bucket === "paused") return "Paused";
  return "Churned";
}

function formatFullAddress(a: CsAccount): string {
  return [
    a.address,
    [a.city, a.state].filter(Boolean).join(", "),
    a.zip,
  ].filter(Boolean).join(" ").trim();
}

function defaultVisitDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  // Skip Sunday -> Monday, Saturday -> Monday
  if (d.getDay() === 6) d.setDate(d.getDate() + 2);
  else if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

function defaultStopTime(index: number): string {
  const totalMin = 9 * 60 + 30 + index * 60; // 09:30, 10:30, 11:30...
  const hh = Math.min(17, Math.floor(totalMin / 60));
  const mm = totalMin % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

interface PointProps {
  companyId: string;
}

interface MetroCluster {
  key: string;
  label: string;
  state: string;
  accounts: CsAccount[];
  centerLat: number;
  centerLng: number;
  mrr: number;
  atRisk: number;
}

interface VisitResponse {
  ok: boolean;
  emailId?: string;
  recipientEmail?: string;
  subject?: string;
  routeUrl?: string | null;
  hubspotTasksCreated?: number;
  briefs?: FieldVisitBrief[];
  error?: string;
}

export default function CsMapView({ accounts }: { accounts: CsAccount[] }) {
  const mapElRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileRef = useRef<L.TileLayer | null>(null);
  const statesLayerRef = useRef<L.GeoJSON | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);

  const [usGeoJson, setUsGeoJson] = useState<GeoJSON.FeatureCollection | null>(null);
  const [zoom, setZoom] = useState<number>(US_ZOOM);
  const [bounds, setBounds] = useState<[number, number, number, number]>([-130, 22, -62, 52]);
  const [activeState, setActiveState] = useState<string | null>(null);

  // Inspection & visit selection
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [inspectedFirmId, setInspectedFirmId] = useState<string | null>(null);
  const [inspectedCluster, setInspectedCluster] = useState<{
    lat: number;
    lng: number;
    accounts: CsAccount[];
    expansionZoom: number;
  } | null>(null);

  // Schedule Visit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState("nick@silentwitness.ai");
  const [ccEmail, setCcEmail] = useState("");
  const [visitDate, setVisitDate] = useState(defaultVisitDate);
  const [generalNotes, setGeneralNotes] = useState("");
  const [logToHubSpot, setLogToHubSpot] = useState(true);
  const [stopTimes, setStopTimes] = useState<Record<string, string>>({});
  const [stopNotes, setStopNotes] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [visitResult, setVisitResult] = useState<VisitResponse | null>(null);

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.companyId, a])),
    [accounts],
  );

  const geoAccounts = useMemo(
    () => accounts.filter((a) => a.lat != null && a.lng != null),
    [accounts],
  );
  const unmappedAccounts = useMemo(
    () => accounts.filter((a) => a.lat == null || a.lng == null),
    [accounts],
  );

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedAccounts = useMemo(
    () => selectedIds.map((id) => accountById.get(id)).filter((a): a is CsAccount => Boolean(a)),
    [selectedIds, accountById],
  );

  // State counts & MRR for choropleth + quick pills
  const stateStats = useMemo(() => {
    const map = new Map<string, { code: string; name: string; count: number; mrr: number; risk: number }>();
    for (const a of geoAccounts) {
      const code = (a.territory ?? "").toUpperCase();
      if (!code || !STATE_BY_CODE.has(code)) continue;
      const cur = map.get(code) ?? {
        code,
        name: STATE_BY_CODE.get(code)!.name,
        count: 0,
        mrr: 0,
        risk: 0,
      };
      cur.count += 1;
      if (!a.churned) cur.mrr += a.mrr;
      if (a.healthBucket === "risk") cur.risk += 1;
      map.set(code, cur);
    }
    return map;
  }, [geoAccounts]);

  const topStates = useMemo(
    () => [...stateStats.values()].sort((a, b) => b.count - a.count),
    [stateStats],
  );

  // Build Supercluster index over all geocoded accounts in the active filtered view
  const clusterIndex = useMemo(() => {
    const sc = new Supercluster<PointProps>({
      radius: 56,
      maxZoom: 14,
      minPoints: 2,
    });
    sc.load(
      geoAccounts.map((a) => ({
        type: "Feature" as const,
        properties: { companyId: a.companyId },
        geometry: {
          type: "Point" as const,
          coordinates: [a.lng!, a.lat!],
        },
      })),
    );
    return sc;
  }, [geoAccounts]);

  // Quick regional clusters (at zoom ~8) for the right sidebar so Nick can jump straight into dense pockets
  const metroClusters = useMemo<MetroCluster[]>(() => {
    const raw = clusterIndex.getClusters([-175, 18, -60, 72], 8);
    const out: MetroCluster[] = [];
    for (const f of raw) {
      const props = f.properties as { cluster?: boolean; cluster_id?: number; companyId?: string };
      if (!props.cluster || props.cluster_id == null) continue;
      const leaves = clusterIndex.getLeaves(props.cluster_id, 200);
      const list = leaves
        .map((lf) => accountById.get(lf.properties.companyId))
        .filter((a): a is CsAccount => Boolean(a));
      if (list.length < 2) continue;
      // Pick the most common city/state in this cluster as its label
      const cityFreq = new Map<string, number>();
      for (const a of list) {
        const k = a.city ? `${a.city}, ${a.territory ?? a.state ?? ""}`.replace(/,\s*$/, "") : (a.territory ?? "Cluster");
        cityFreq.set(k, (cityFreq.get(k) ?? 0) + 1);
      }
      const topCity = [...cityFreq.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "Cluster";
      const [lng, lat] = f.geometry.coordinates;
      out.push({
        key: `mc-${props.cluster_id}`,
        label: `${topCity} area`,
        state: list[0]?.territory ?? "",
        accounts: list,
        centerLat: lat,
        centerLng: lng,
        mrr: list.filter((a) => !a.churned).reduce((s, a) => s + a.mrr, 0),
        atRisk: list.filter((a) => a.healthBucket === "risk").length,
      });
    }
    return out.sort((a, b) => b.accounts.length - a.accounts.length).slice(0, 8);
  }, [clusterIndex, accountById]);

  // Visible accounts inside current map viewport
  const visibleAccounts = useMemo(() => {
    const [w, s, e, n] = bounds;
    return geoAccounts.filter((a) => a.lng! >= w && a.lng! <= e && a.lat! >= s && a.lat! <= n);
  }, [geoAccounts, bounds]);

  // Load bundled US states GeoJSON once
  useEffect(() => {
    let alive = true;
    fetch("/us-states.json")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (alive && data?.features) setUsGeoJson(data as GeoJSON.FeatureCollection);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  // Helper actions for selection
  const toggleSelect = useCallback((companyId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(companyId)) return prev.filter((id) => id !== companyId);
      if (prev.length >= MAX_VISIT_STOPS) return prev;
      return [...prev, companyId];
    });
  }, []);

  const addManyToVisit = useCallback((list: CsAccount[]) => {
    setSelectedIds((prev) => {
      const next = [...prev];
      for (const a of list) {
        if (next.length >= MAX_VISIT_STOPS) break;
        if (!next.includes(a.companyId)) next.push(a.companyId);
      }
      return next;
    });
  }, []);

  const moveStop = (idx: number, delta: -1 | 1) => {
    setSelectedIds((prev) => {
      const j = idx + delta;
      if (j < 0 || j >= prev.length) return prev;
      const copy = [...prev];
      [copy[idx], copy[j]] = [copy[j], copy[idx]];
      return copy;
    });
  };

  const optimizeOrder = () => {
    if (selectedAccounts.length <= 2) return;
    const withGeo = selectedAccounts.filter((a) => a.lat != null && a.lng != null);
    const noGeo = selectedAccounts.filter((a) => a.lat == null || a.lng == null);
    if (withGeo.length <= 2) return;
    const remaining = [...withGeo];
    const ordered: CsAccount[] = [remaining.shift()!];
    while (remaining.length) {
      const last = ordered[ordered.length - 1];
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const d = milesBetween({ lat: last.lat!, lng: last.lng! }, { lat: remaining[i].lat!, lng: remaining[i].lng! });
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      ordered.push(remaining.splice(bestIdx, 1)[0]);
    }
    setSelectedIds([...ordered, ...noGeo].map((a) => a.companyId));
  };

  const zoomToState = useCallback((code: string) => {
    const meta = STATE_BY_CODE.get(code);
    const map = mapRef.current;
    if (!meta || !map) return;
    setActiveState(code);
    setInspectedCluster(null);
    setInspectedFirmId(null);
    // If we have geocoded accounts inside that state, fit closely around them (with generous padding)
    const inState = geoAccounts.filter((a) => (a.territory ?? "").toUpperCase() === code);
    if (inState.length >= 2) {
      const b = L.latLngBounds(inState.map((a) => [a.lat!, a.lng!] as [number, number]));
      map.flyToBounds(b.pad(0.25), { maxZoom: 10, duration: 0.7 });
    } else if (inState.length === 1) {
      map.flyTo([inState[0].lat!, inState[0].lng!], 10, { duration: 0.7 });
    } else {
      map.flyToBounds(meta.bounds, { maxZoom: meta.zoom + 1, duration: 0.7 });
    }
  }, [geoAccounts]);

  const resetToUs = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    setActiveState(null);
    setInspectedCluster(null);
    setInspectedFirmId(null);
    map.flyTo(US_CENTER, US_ZOOM, { duration: 0.7 });
  }, []);

  // Initialize Leaflet map once
  useEffect(() => {
    const el = mapElRef.current;
    if (!el || mapRef.current) return;

    const map = L.map(el, {
      center: US_CENTER,
      zoom: US_ZOOM,
      minZoom: 3,
      maxZoom: 18,
      zoomControl: true,
      scrollWheelZoom: true,
    });
    mapRef.current = map;

    const isDark = document.documentElement.classList.contains("dark");
    const tile = L.tileLayer(isDark ? DARK_TILES : LIGHT_TILES, {
      attribution: TILE_ATTR,
      subdomains: "abcd",
      maxZoom: 19,
    }).addTo(map);
    tileRef.current = tile;

    const markersGroup = L.layerGroup().addTo(map);
    markersLayerRef.current = markersGroup;

    const syncViewport = () => {
      const b = map.getBounds();
      setZoom(Math.round(map.getZoom()));
      setBounds([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    };
    map.on("moveend zoomend", syncViewport);
    map.on("click", () => {
      setInspectedCluster(null);
      setInspectedFirmId(null);
    });
    syncViewport();

    // Watch theme toggle (.dark on <html>) to swap basemap cleanly
    const obs = new MutationObserver(() => {
      const darkNow = document.documentElement.classList.contains("dark");
      tileRef.current?.setUrl(darkNow ? DARK_TILES : LIGHT_TILES);
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });

    return () => {
      obs.disconnect();
      map.remove();
      mapRef.current = null;
      tileRef.current = null;
      statesLayerRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  // Render interactive US States GeoJSON overlay (visible & clickable at national zoom <= 5)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !usGeoJson) return;

    if (statesLayerRef.current) {
      map.removeLayer(statesLayerRef.current);
      statesLayerRef.current = null;
    }

    const showStatesFill = zoom <= 5;
    const maxCount = Math.max(1, ...[...stateStats.values()].map((s) => s.count));

    const layer = L.geoJSON(usGeoJson, {
      interactive: showStatesFill,
      style: (feature) => {
        const code = stateCodeFromGeoName(feature?.properties?.name);
        const stat = code ? stateStats.get(code) : undefined;
        const count = stat?.count ?? 0;
        if (!showStatesFill) {
          return {
            fillOpacity: 0,
            color: "#94a3b8",
            weight: code && code === activeState ? 2 : 0.6,
            opacity: code && code === activeState ? 0.65 : 0.25,
          };
        }
        const intensity = count > 0 ? 0.16 + 0.36 * Math.sqrt(count / maxCount) : 0.02;
        return {
          fillColor: count > 0 ? "#3560d8" : "#94a3b8",
          fillOpacity: intensity,
          color: count > 0 ? "#2c50bd" : "#94a3b8",
          weight: count > 0 ? 1.25 : 0.6,
          opacity: count > 0 ? 0.6 : 0.35,
        };
      },
      onEachFeature: (feature, fLayer) => {
        if (!showStatesFill) return;
        const name = String(feature?.properties?.name ?? "");
        const code = stateCodeFromGeoName(name);
        const stat = code ? stateStats.get(code) : undefined;
        const count = stat?.count ?? 0;
        const tip = count > 0
          ? `<strong>${name} (${code})</strong><br/>${count} account${count === 1 ? "" : "s"} · $${Math.round(stat!.mrr).toLocaleString()} MRR<br/><span style="opacity:.75">Click to zoom into ${code}</span>`
          : `<strong>${name}</strong><br/>0 accounts in current filter`;
        fLayer.bindTooltip(tip, { sticky: true, direction: "top", opacity: 0.96 });
        fLayer.on("mouseover", () => {
          (fLayer as L.Path).setStyle({ weight: 2.2, fillOpacity: count > 0 ? 0.55 : 0.12 });
        });
        fLayer.on("mouseout", () => {
          layer.resetStyle(fLayer as L.Path);
        });
        fLayer.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          if (code) zoomToState(code);
        });
      },
    }).addTo(map);

    // Keep state polygons beneath pins/clusters
    layer.bringToBack();
    statesLayerRef.current = layer;
  }, [usGeoJson, stateStats, zoom, activeState, zoomToState]);

  // Render Supercluster clusters & individual pins on viewport/selection change
  useEffect(() => {
    const map = mapRef.current;
    const group = markersLayerRef.current;
    if (!map || !group) return;

    group.clearLayers();
    const padded: [number, number, number, number] = [
      Math.max(-180, bounds[0] - 1),
      Math.max(-85, bounds[1] - 1),
      Math.min(180, bounds[2] + 1),
      Math.min(85, bounds[3] + 1),
    ];
    const items = clusterIndex.getClusters(padded, Math.max(0, Math.min(18, zoom)));

    for (const f of items) {
      const [lng, lat] = f.geometry.coordinates;
      const props = f.properties as {
        cluster?: boolean;
        cluster_id?: number;
        point_count?: number;
        companyId?: string;
      };

      if (props.cluster && props.cluster_id != null) {
        const count = props.point_count ?? 2;
        const leaves = clusterIndex.getLeaves(props.cluster_id, 200);
        const clusterAccounts = leaves
          .map((lf) => accountById.get(lf.properties.companyId))
          .filter((a): a is CsAccount => Boolean(a));
        const hasRisk = clusterAccounts.some((a) => a.healthBucket === "risk");
        const selectedInCluster = clusterAccounts.filter((a) => selectedSet.has(a.companyId)).length;
        const size = count >= 30 ? 44 : count >= 10 ? 38 : 32;

        const icon = L.divIcon({
          className: "sw-cluster-marker",
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
          html: `
            <div style="
              width:${size}px;height:${size}px;border-radius:9999px;
              background:${selectedInCluster > 0 ? "#2563eb" : "#0b1734"};
              color:#ffffff;font-weight:700;font-size:${count >= 30 ? 13 : 12}px;
              display:flex;align-items:center;justify-content:center;
              border:2.5px solid ${selectedInCluster > 0 ? "#93c5fd" : hasRisk ? "#f97066" : "#47cd89"};
              box-shadow:0 4px 12px rgba(6,16,34,0.32);cursor:pointer;position:relative;
              font-family:Inter,system-ui,sans-serif;
            ">
              ${count}
              ${selectedInCluster > 0 ? `<span style="position:absolute;top:-5px;right:-5px;background:#12a05e;color:#fff;font-size:9px;min-width:16px;height:16px;padding:0 3px;border-radius:9999px;display:flex;align-items:center;justify-content:center;border:1.5px solid #fff;">${selectedInCluster}</span>` : ""}
            </div>
          `,
        });

        const marker = L.marker([lat, lng], { icon }).addTo(group);
        const clusterId = props.cluster_id;
        marker.bindTooltip(
          `<strong>${count} customer firms</strong>${selectedInCluster > 0 ? ` (${selectedInCluster} selected)` : ""}<br/><span style="opacity:.8">Click to zoom &amp; inspect cluster</span>`,
          { direction: "top", offset: [0, -size / 2] },
        );
        marker.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          const expZoom = Math.min(clusterIndex.getClusterExpansionZoom(clusterId), 15);
          setInspectedFirmId(null);
          if (zoom <= 5) {
            // At national view, smoothly zoom into this cluster's region
            const b = L.latLngBounds(clusterAccounts.map((a) => [a.lat!, a.lng!] as [number, number]));
            map.flyToBounds(b.pad(0.3), { maxZoom: Math.max(expZoom, 9), duration: 0.65 });
          } else {
            // When already inside a state/region, open the Cluster Inspector so Nick can select the whole cluster OR zoom closer!
            setInspectedCluster({ lat, lng, accounts: clusterAccounts, expansionZoom: expZoom });
          }
        });
      } else if (props.companyId) {
        const acc = accountById.get(props.companyId);
        if (!acc) continue;
        const isSel = selectedSet.has(acc.companyId);
        const isInsp = inspectedFirmId === acc.companyId;
        const fill = healthColor(acc.healthBucket);
        const size = isSel || isInsp ? 22 : 16;

        const icon = L.divIcon({
          className: "sw-firm-pin",
          iconSize: [size, size],
          iconAnchor: [size / 2, size / 2],
          html: `
            <div style="
              width:${size}px;height:${size}px;border-radius:9999px;
              background:${isSel ? "#2563eb" : fill};
              border:${isSel ? "2.5px solid #ffffff" : "2px solid #ffffff"};
              box-shadow:0 2px 8px rgba(6,16,34,0.35)${isSel ? ",0 0 0 2.5px #2563eb" : ""};
              display:flex;align-items:center;justify-content:center;
              color:#fff;font-size:11px;font-weight:700;cursor:pointer;
            ">${isSel ? "✓" : ""}</div>
          `,
        });

        const marker = L.marker([lat, lng], { icon, zIndexOffset: isSel ? 500 : 100 }).addTo(group);
        marker.bindTooltip(
          `<strong>${acc.firm}</strong><br/>${acc.city ? `${acc.city}, ${acc.territory ?? acc.state ?? ""}` : (acc.territory ?? "")} · ${acc.planName}${acc.mrr > 0 ? ` ($${Math.round(acc.mrr)}/mo)` : ""}`,
          { direction: "top", offset: [0, -size / 2] },
        );
        marker.on("click", (ev) => {
          L.DomEvent.stopPropagation(ev);
          setInspectedCluster(null);
          setInspectedFirmId(acc.companyId);
        });
      }
    }
  }, [clusterIndex, bounds, zoom, accountById, selectedSet, inspectedFirmId]);

  const inspectedFirm = inspectedFirmId ? accountById.get(inspectedFirmId) ?? null : null;

  const openScheduleModal = () => {
    setVisitResult(null);
    setStopTimes((prev) => {
      const next = { ...prev };
      selectedAccounts.forEach((a, idx) => {
        if (!next[a.companyId]) next[a.companyId] = defaultStopTime(idx);
      });
      return next;
    });
    setModalOpen(true);
  };

  const submitVisit = async () => {
    if (!selectedAccounts.length || !recipientEmail.trim() || !visitDate) return;
    setSubmitting(true);
    setVisitResult(null);
    try {
      const res = await fetch("/api/cs/field-visit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          recipientEmail: recipientEmail.trim(),
          ccEmails: ccEmail.trim() ? [ccEmail.trim()] : [],
          visitDate,
          generalNotes: generalNotes.trim() || undefined,
          logToHubSpot,
          stops: selectedAccounts.map((a, idx) => ({
            companyId: a.companyId,
            stopTime: stopTimes[a.companyId] || defaultStopTime(idx),
            note: stopNotes[a.companyId]?.trim() || undefined,
          })),
        }),
      });
      const data = (await res.json()) as VisitResponse;
      setVisitResult(data);
    } catch (e) {
      setVisitResult({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const routePreviewUrl = useMemo(
    () => googleMapsRouteUrl(selectedAccounts.map((a) => formatFullAddress(a)).filter(Boolean)),
    [selectedAccounts],
  );

  return (
    <div className="space-y-4">
      {/* Main 2-column Map + Field Visit Route Planner */}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        {/* Interactive US Map Card */}
        <Card className="overflow-hidden">
          {/* Map top bar: breadcrumb + quick state jump pills + select visible */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-100 px-3.5 py-2.5 dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={resetToUs}
                className={clsx(
                  "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition",
                  !activeState && zoom <= 5
                    ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                    : "border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800",
                )}
              >
                <RotateCcw className="h-3 w-3" />
                US Map
              </button>
              {activeState ? (
                <span className="inline-flex items-center gap-1 rounded-md bg-blue-50 px-2 py-1 text-xs font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                  → {STATE_BY_CODE.get(activeState)?.name ?? activeState}
                </span>
              ) : null}
              <span className="hidden h-4 w-px bg-zinc-200 sm:inline-block dark:bg-zinc-700" />
              {topStates.slice(0, 6).map((st) => (
                <button
                  key={st.code}
                  type="button"
                  onClick={() => zoomToState(st.code)}
                  className={clsx(
                    "rounded-md px-2 py-1 text-xs font-medium transition",
                    activeState === st.code
                      ? "bg-blue-600 text-white"
                      : "bg-zinc-100 text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700",
                  )}
                >
                  {st.code} <span className="opacity-70">{st.count}</span>
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              {zoom >= 6 && visibleAccounts.length > 0 ? (
                <button
                  type="button"
                  onClick={() => addManyToVisit(visibleAccounts)}
                  className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 transition hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-300 dark:hover:bg-blue-900/60"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Select visible ({Math.min(visibleAccounts.length, MAX_VISIT_STOPS)})
                </button>
              ) : null}
              <span className="text-[11px] text-zinc-400 dark:text-zinc-500">
                {geoAccounts.length} mapped · zoom {zoom}
              </span>
            </div>
          </div>

          {/* Leaflet canvas + floating inspector cards */}
          <div className="relative isolate h-[560px] w-full bg-zinc-100 dark:bg-zinc-950">
            <div ref={mapElRef} className="z-0 h-full w-full" />

            {/* Hint banner at national zoom */}
            {zoom <= 5 && !inspectedFirm && !inspectedCluster ? (
              <div className="pointer-events-none absolute bottom-3 left-3 z-[400] rounded-lg border border-zinc-200/90 bg-white/95 px-3 py-1.5 text-xs text-zinc-600 shadow-sm backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-300">
                Click any highlighted state to zoom in and explore regional customer clusters.
              </div>
            ) : null}

            {/* Legend */}
            <div className="pointer-events-none absolute right-3 bottom-3 z-[400] hidden items-center gap-2.5 rounded-lg border border-zinc-200/90 bg-white/95 px-2.5 py-1.5 text-[11px] text-zinc-600 shadow-sm backdrop-blur sm:flex dark:border-zinc-700 dark:bg-zinc-900/95 dark:text-zinc-300">
              <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full bg-[#12a05e]" /> Healthy</span>
              <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full bg-[#ca8a04]" /> Attention</span>
              <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full bg-[#d92d20]" /> At risk</span>
              <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full bg-[#7c3aed]" /> Paused</span>
              <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-full bg-[#2563eb]" /> Selected</span>
            </div>

            {/* Individual Firm Inspector Overlay */}
            {inspectedFirm ? (
              <div className="absolute top-3 right-3 z-[450] w-[min(320px,calc(100%-24px))] rounded-xl border border-zinc-200 bg-white p-3.5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <Link
                      href={`/firms/${inspectedFirm.companyId}`}
                      className="block truncate text-sm font-semibold text-zinc-900 hover:text-blue-600 dark:text-zinc-100 dark:hover:text-blue-400"
                    >
                      {inspectedFirm.firm}
                    </Link>
                    <div className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                      {formatFullAddress(inspectedFirm) || [inspectedFirm.city, inspectedFirm.territory].filter(Boolean).join(", ") || "Address not on file"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInspectedFirmId(null)}
                    className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800"
                    aria-label="Close firm card"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <Badge tone={healthTone(inspectedFirm.healthBucket)}>
                    {healthLabel(inspectedFirm.healthBucket)}
                    {inspectedFirm.healthScore != null ? ` · ${inspectedFirm.healthScore}` : ""}
                  </Badge>
                  <Badge tone="default">
                    {inspectedFirm.planName}{inspectedFirm.mrr > 0 ? ` · $${Math.round(inspectedFirm.mrr)}/mo` : ""}
                  </Badge>
                  {inspectedFirm.cms ? <Badge tone="blue">{inspectedFirm.cms}</Badge> : null}
                </div>

                <div className="mt-2.5 space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
                  <div>
                    <span className="text-zinc-400">Cases:</span>{" "}
                    {inspectedFirm.cases30d} in 30d · {inspectedFirm.casesLifetime} lifetime
                    {inspectedFirm.daysSinceLastCase != null ? ` (last ${inspectedFirm.daysSinceLastCase}d ago)` : ""}
                  </div>
                  {inspectedFirm.primaryContactName ? (
                    <div>
                      <span className="text-zinc-400">Primary contact:</span> {inspectedFirm.primaryContactName}
                    </div>
                  ) : null}
                  {inspectedFirm.renewalDate ? (
                    <div>
                      <span className="text-zinc-400">Renewal:</span> {inspectedFirm.renewalDate.slice(0, 10)}
                      {inspectedFirm.renewalDays != null ? ` (${inspectedFirm.renewalDays}d)` : ""}
                    </div>
                  ) : null}
                  <div className="pt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                    {inspectedFirm.nextAction}
                  </div>
                </div>

                <div className="mt-3 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => toggleSelect(inspectedFirm.companyId)}
                    disabled={!selectedSet.has(inspectedFirm.companyId) && selectedIds.length >= MAX_VISIT_STOPS}
                    className={clsx(
                      "inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition disabled:opacity-50",
                      selectedSet.has(inspectedFirm.companyId)
                        ? "border border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                        : "bg-blue-600 text-white hover:bg-blue-700",
                    )}
                  >
                    {selectedSet.has(inspectedFirm.companyId) ? (
                      <>
                        <Check className="h-3.5 w-3.5" /> Selected for visit
                      </>
                    ) : (
                      <>
                        <Plus className="h-3.5 w-3.5" /> Add to field visit
                      </>
                    )}
                  </button>
                  <Link
                    href={`/firms/${inspectedFirm.companyId}`}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    Open
                  </Link>
                </div>
              </div>
            ) : null}

            {/* Cluster Inspector Overlay (select whole cluster or pick individual firms) */}
            {inspectedCluster ? (
              <div className="absolute top-3 right-3 z-[450] flex max-h-[460px] w-[min(340px,calc(100%-24px))] flex-col overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                <div className="flex items-center justify-between gap-2 border-b border-zinc-100 px-3.5 py-2.5 dark:border-zinc-800">
                  <div>
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      Cluster · {inspectedCluster.accounts.length} firms
                    </div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400">
                      ${Math.round(inspectedCluster.accounts.filter((a) => !a.churned).reduce((s, a) => s + a.mrr, 0)).toLocaleString()} MRR
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInspectedCluster(null)}
                    className="rounded-md p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800"
                    aria-label="Close cluster card"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="flex items-center gap-2 border-b border-zinc-100 bg-zinc-50/70 px-3.5 py-2 dark:border-zinc-800 dark:bg-zinc-800/40">
                  <button
                    type="button"
                    onClick={() => addManyToVisit(inspectedCluster.accounts)}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-blue-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Select cluster ({Math.min(inspectedCluster.accounts.length, MAX_VISIT_STOPS)})
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const map = mapRef.current;
                      if (!map) return;
                      const b = L.latLngBounds(inspectedCluster.accounts.map((a) => [a.lat!, a.lng!] as [number, number]));
                      map.flyToBounds(b.pad(0.25), { maxZoom: Math.max(inspectedCluster.expansionZoom, 13), duration: 0.55 });
                      setInspectedCluster(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    Zoom in
                  </button>
                </div>

                <div className="flex-1 divide-y divide-zinc-100 overflow-y-auto dark:divide-zinc-800">
                  {inspectedCluster.accounts.map((a) => {
                    const isSel = selectedSet.has(a.companyId);
                    return (
                      <div
                        key={a.companyId}
                        className="flex items-start justify-between gap-2 px-3.5 py-2 hover:bg-zinc-50/70 dark:hover:bg-zinc-800/40"
                      >
                        <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            checked={isSel}
                            disabled={!isSel && selectedIds.length >= MAX_VISIT_STOPS}
                            onChange={() => toggleSelect(a.companyId)}
                            className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500"
                          />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                              {a.firm}
                            </div>
                            <div className="truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                              {a.address ? `${a.address}, ${a.city ?? ""}` : [a.city, a.territory].filter(Boolean).join(", ")}
                            </div>
                          </div>
                        </label>
                        <Badge tone={healthTone(a.healthBucket)}>
                          {a.healthScore != null ? a.healthScore : healthLabel(a.healthBucket)}
                        </Badge>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </Card>

        {/* Right-Hand Field Visit Planner & Cluster Sidebar */}
        <Card className="flex h-[612px] flex-col overflow-hidden">
          <div className="border-b border-zinc-100 px-4 py-3 dark:border-zinc-800">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Route className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Field visit planner
                </h3>
              </div>
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                {selectedAccounts.length}/{MAX_VISIT_STOPS} stops
              </span>
            </div>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Select firms or regional clusters on the map, then schedule a visit to email Nick a full researched dossier.
            </p>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
            {selectedAccounts.length > 0 ? (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
                    Selected route
                  </span>
                  <div className="flex items-center gap-2">
                    {selectedAccounts.length >= 3 ? (
                      <button
                        type="button"
                        onClick={optimizeOrder}
                        className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                      >
                        Optimize order
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => setSelectedIds([])}
                      className="text-[11px] font-medium text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                {selectedAccounts.map((a, idx) => (
                  <div
                    key={a.companyId}
                    className="rounded-xl border border-zinc-200 bg-zinc-50/60 p-2.5 dark:border-zinc-700/80 dark:bg-zinc-800/50"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-start gap-2">
                        <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[11px] font-bold text-white">
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => {
                              if (a.lat != null && a.lng != null) {
                                mapRef.current?.flyTo([a.lat, a.lng], 13, { duration: 0.5 });
                                setInspectedFirmId(a.companyId);
                              }
                            }}
                            className="block truncate text-left text-xs font-semibold text-zinc-900 hover:text-blue-600 dark:text-zinc-100 dark:hover:text-blue-400"
                          >
                            {a.firm}
                          </button>
                          <div className="mt-0.5 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                            {formatFullAddress(a) || [a.city, a.territory].filter(Boolean).join(", ") || "Address missing — LLM will look up"}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => moveStop(idx, -1)}
                          disabled={idx === 0}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 disabled:opacity-30 dark:hover:bg-zinc-700"
                          aria-label="Move up"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveStop(idx, 1)}
                          disabled={idx === selectedAccounts.length - 1}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-200/70 hover:text-zinc-700 disabled:opacity-30 dark:hover:bg-zinc-700"
                          aria-label="Move down"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleSelect(a.companyId)}
                          className="rounded p-1 text-zinc-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50"
                          aria-label="Remove stop"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2 pl-7 text-[11px]">
                      <Badge tone={healthTone(a.healthBucket)}>
                        {healthLabel(a.healthBucket)}{a.healthScore != null ? ` · ${a.healthScore}` : ""}
                      </Badge>
                      <span className="text-zinc-500 dark:text-zinc-400">
                        {a.planName}{a.mrr > 0 ? ` · $${Math.round(a.mrr)}` : ""}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
                  Top customer clusters
                </div>
                {metroClusters.length ? (
                  <div className="space-y-2">
                    {metroClusters.map((mc) => (
                      <div
                        key={mc.key}
                        className="rounded-xl border border-zinc-200 bg-white p-2.5 transition hover:border-blue-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-blue-800"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                              <MapPin className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                              <span className="truncate">{mc.label}</span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                              {mc.accounts.length} firms · ${Math.round(mc.mrr).toLocaleString()} MRR
                              {mc.atRisk > 0 ? ` · ${mc.atRisk} at risk` : ""}
                            </div>
                          </div>
                        </div>
                        <div className="mt-2 flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              const map = mapRef.current;
                              if (!map) return;
                              if (mc.state) setActiveState(mc.state);
                              const b = L.latLngBounds(mc.accounts.map((a) => [a.lat!, a.lng!] as [number, number]));
                              map.flyToBounds(b.pad(0.25), { maxZoom: 12, duration: 0.65 });
                            }}
                            className="flex-1 rounded-lg border border-zinc-200 bg-white px-2 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                          >
                            Zoom to cluster
                          </button>
                          <button
                            type="button"
                            onClick={() => addManyToVisit(mc.accounts)}
                            className="flex-1 rounded-lg bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300 dark:hover:bg-blue-900/60"
                          >
                            Select {Math.min(mc.accounts.length, MAX_VISIT_STOPS)}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Zoom into any state on the map and click firm pins to build a field visit list.
                  </p>
                )}

                {unmappedAccounts.length > 0 ? (
                  <div className="pt-2">
                    <div className="mb-1.5 text-[11px] font-semibold tracking-wide text-zinc-400 uppercase">
                      Missing address ({unmappedAccounts.length})
                    </div>
                    <div className="space-y-1">
                      {unmappedAccounts.slice(0, 6).map((a) => (
                        <div key={a.companyId} className="flex items-center justify-between gap-2 text-xs">
                          <Link
                            href={`/firms/${a.companyId}`}
                            className="truncate text-zinc-600 hover:text-blue-600 dark:text-zinc-300"
                          >
                            {a.firm}
                          </Link>
                          <button
                            type="button"
                            onClick={() => toggleSelect(a.companyId)}
                            className="shrink-0 text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                          >
                            + Add
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}
          </div>

          {/* Sticky footer CTA */}
          <div className="border-t border-zinc-100 bg-zinc-50/70 p-3.5 dark:border-zinc-800 dark:bg-zinc-900/80">
            <div className="flex flex-col gap-2">
              <Button
                variant="primary"
                disabled={selectedAccounts.length === 0}
                onClick={openScheduleModal}
                className="w-full"
              >
                <Calendar className="h-4 w-4" />
                Schedule Visit{selectedAccounts.length > 0 ? ` (${selectedAccounts.length} firm${selectedAccounts.length === 1 ? "" : "s"})` : ""}
              </Button>
              {routePreviewUrl && selectedAccounts.length >= 2 ? (
                <a
                  href={routePreviewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
                >
                  <Navigation className="h-3.5 w-3.5" />
                  Preview route in Google Maps
                </a>
              ) : null}
            </div>
          </div>
        </Card>
      </div>

      {/* Schedule Field Visit Modal */}
      {modalOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/55 p-4 backdrop-blur-xs"
          onClick={() => { if (!submitting) setModalOpen(false); }}
        >
          <div
            role="dialog"
            aria-label="Schedule Field Visit"
            className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl dark:border-zinc-700 dark:bg-zinc-900"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="flex items-start justify-between gap-3 border-b border-zinc-100 px-5 py-4 dark:border-zinc-800">
              <div>
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                  <h2 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
                    Schedule Field Visit &amp; Email Dossier
                  </h2>
                </div>
                <p className="mt-0.5 text-xs text-zinc-500 dark:text-zinc-400">
                  Pulls HubSpot notes, Read.ai meetings, Stripe usage, and runs live LLM web research for hours of operation, firm owners, lead case manager / ops, and staff.
                </p>
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setModalOpen(false)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:opacity-40 dark:hover:bg-zinc-800"
                aria-label="Close modal"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal body */}
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
              {visitResult?.ok ? (
                <div className="space-y-4">
                  <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 dark:border-emerald-900/60 dark:bg-emerald-950/40">
                    <div className="flex items-start gap-2.5">
                      <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold text-emerald-900 dark:text-emerald-100">
                          Visit dossier emailed to {visitResult.recipientEmail}
                        </div>
                        <div className="mt-1 text-xs text-emerald-800/90 dark:text-emerald-300">
                          Subject: <span className="font-medium">{visitResult.subject}</span>
                          {visitResult.hubspotTasksCreated ? ` · ${visitResult.hubspotTasksCreated} HubSpot visit task${visitResult.hubspotTasksCreated === 1 ? "" : "s"} logged` : ""}
                        </div>
                        {visitResult.routeUrl ? (
                          <a
                            href={visitResult.routeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-800"
                          >
                            <Navigation className="h-3.5 w-3.5" />
                            Open Route in Google Maps
                          </a>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  {/* Inline dossier preview */}
                  <div className="space-y-3">
                    <div className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">
                      Briefing Preview ({visitResult.briefs?.length ?? 0} stops)
                    </div>
                    {(visitResult.briefs ?? []).map((b, idx) => (
                      <div
                        key={b.companyId}
                        className="rounded-xl border border-zinc-200 bg-zinc-50/60 p-3.5 text-xs dark:border-zinc-800 dark:bg-zinc-800/40"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                            {idx + 1}. {b.stopTime} — {b.firmName}
                          </div>
                          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                            {b.planSummary}
                          </span>
                        </div>
                        <div className="mt-1.5 grid gap-1 text-zinc-600 dark:text-zinc-300">
                          <div><span className="font-medium text-zinc-500">Address:</span> {b.verifiedAddress || "Not on file"}</div>
                          <div><span className="font-medium text-zinc-500">Hours:</span> {b.hoursOfOperation}</div>
                          <div><span className="font-medium text-zinc-500">Who they are:</span> {b.firmDescription}</div>
                          <div><span className="font-medium text-zinc-500">Previous context:</span> {b.previousContextSummary}</div>
                          <div>
                            <span className="font-medium text-zinc-500">Owners / Partners:</span>{" "}
                            {b.firmOwnersAndPartners.length
                              ? b.firmOwnersAndPartners.map((p) => `${p.name}${p.role ? ` (${p.role})` : ""}`).join(", ")
                              : "Not listed"}
                          </div>
                          <div>
                            <span className="font-medium text-zinc-500">Lead Case Manager / Ops:</span>{" "}
                            {b.leadCaseManagerAndOps.length
                              ? b.leadCaseManagerAndOps.map((p) => `${p.name}${p.role ? ` (${p.role})` : ""}`).join(", ")
                              : "Ask front desk"}
                          </div>
                          {b.accountContacts.length ? (
                            <div>
                              <span className="font-medium text-zinc-500">On account:</span>{" "}
                              {b.accountContacts.map((p) => p.name).join(", ")}
                            </div>
                          ) : null}
                        </div>
                        <div className="mt-2 flex items-center gap-3 text-[11px]">
                          <Link href={`/firms/${b.companyId}`} className="font-medium text-blue-600 hover:underline dark:text-blue-400">
                            Open Firm Page
                          </Link>
                          {b.googleMapsUrl ? (
                            <a href={b.googleMapsUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 font-medium text-blue-600 hover:underline dark:text-blue-400">
                              Google Maps <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <>
                  {visitResult?.error ? (
                    <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                      {visitResult.error}
                    </div>
                  ) : null}

                  {/* Recipient & Date */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                        Send visit brief to
                      </label>
                      <input
                        type="email"
                        value={recipientEmail}
                        onChange={(e) => setRecipientEmail(e.target.value)}
                        disabled={submitting}
                        placeholder="nick@silentwitness.ai"
                        className={inputCls}
                      />
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {TEAM_RECIPIENTS.map((r) => (
                          <button
                            key={r.email}
                            type="button"
                            disabled={submitting}
                            onClick={() => setRecipientEmail(r.email)}
                            className={clsx(
                              "rounded-md px-2 py-0.5 text-[11px] font-medium transition",
                              recipientEmail.toLowerCase() === r.email
                                ? "bg-blue-600 text-white"
                                : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700",
                            )}
                          >
                            {r.label.split(" ")[0]}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                          Visit date
                        </label>
                        <input
                          type="date"
                          value={visitDate}
                          onChange={(e) => setVisitDate(e.target.value)}
                          disabled={submitting}
                          className={inputCls}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                          CC (optional)
                        </label>
                        <input
                          type="email"
                          value={ccEmail}
                          onChange={(e) => setCcEmail(e.target.value)}
                          disabled={submitting}
                          placeholder="saif@silentwitness.ai"
                          className={inputCls}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Stops list with stop-by times & per-firm notes */}
                  <div>
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                        Scheduled stops ({selectedAccounts.length})
                      </span>
                      <span className="text-[11px] text-zinc-400">
                        Set the time Nick plans to stop by each office
                      </span>
                    </div>
                    <div className="space-y-2">
                      {selectedAccounts.map((a, idx) => (
                        <div
                          key={a.companyId}
                          className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3 dark:border-zinc-800 dark:bg-zinc-800/40"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[10px] font-bold text-white">
                                  {idx + 1}
                                </span>
                                <span className="truncate">{a.firm}</span>
                              </div>
                              <div className="mt-0.5 pl-6.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                                {formatFullAddress(a) || [a.city, a.territory].filter(Boolean).join(", ") || "Address will be researched by LLM"}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Clock className="h-3.5 w-3.5 text-zinc-400" />
                              <input
                                type="time"
                                value={stopTimes[a.companyId] || defaultStopTime(idx)}
                                onChange={(e) => setStopTimes((prev) => ({ ...prev, [a.companyId]: e.target.value }))}
                                disabled={submitting}
                                className="rounded-lg border border-zinc-300 bg-white px-2 py-1 text-xs text-zinc-900 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
                              />
                            </div>
                          </div>
                          <input
                            type="text"
                            value={stopNotes[a.companyId] ?? ""}
                            onChange={(e) => setStopNotes((prev) => ({ ...prev, [a.companyId]: e.target.value }))}
                            disabled={submitting}
                            placeholder="Optional visit note for this firm (e.g. drop off coffee, meet case managers)…"
                            className="mt-2 w-full rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-xs text-zinc-800 placeholder:text-zinc-400 focus:border-blue-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200"
                          />
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* General trip notes + HubSpot task toggle */}
                  <div>
                    <label className="mb-1 block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      General visit notes (optional)
                    </label>
                    <textarea
                      rows={2}
                      value={generalNotes}
                      onChange={(e) => setGeneralNotes(e.target.value)}
                      disabled={submitting}
                      placeholder="Overall goal for the day's cluster route…"
                      className={inputCls}
                    />
                  </div>

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      checked={logToHubSpot}
                      onChange={(e) => setLogToHubSpot(e.target.checked)}
                      disabled={submitting}
                      className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span>Also create scheduled field-visit tasks on each company in HubSpot</span>
                  </label>

                  {submitting ? (
                    <div className="flex items-center gap-2.5 rounded-xl border border-blue-200 bg-blue-50 px-3.5 py-3 text-xs text-blue-800 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200">
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
                      <div>
                        <div className="font-semibold">
                          Researching {selectedAccounts.length} firm{selectedAccounts.length === 1 ? "" : "s"} &amp; building visit email…
                        </div>
                        <div className="mt-0.5 text-[11px] opacity-85">
                          Pulling HubSpot history, Read.ai meetings, Stripe usage, and searching the web for hours of operation, firm owners, lead case manager / ops &amp; staff. This usually takes 15–35 seconds.
                        </div>
                      </div>
                    </div>
                  ) : null}
                </>
              )}
            </div>

            {/* Modal footer */}
            <div className="flex items-center justify-between gap-2 border-t border-zinc-100 bg-zinc-50/70 px-5 py-3 dark:border-zinc-800 dark:bg-zinc-900/80">
              <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                <Users className="h-3.5 w-3.5" />
                <span>Sent from dashboard@silentwitness.ai</span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => setModalOpen(false)}
                >
                  {visitResult?.ok ? "Done" : "Cancel"}
                </Button>
                {!visitResult?.ok ? (
                  <Button
                    variant="primary"
                    disabled={submitting || !selectedAccounts.length || !recipientEmail.trim() || !visitDate}
                    onClick={() => void submitVisit()}
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Researching &amp; Sending…
                      </>
                    ) : (
                      <>
                        <Mail className="h-4 w-4" />
                        Schedule &amp; Email Visit Brief
                      </>
                    )}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
