import { useState, useRef } from 'react'
import { useNavigate } from 'react-router'

import ToolPicker from '../components/DrawingSpace/ToolPicker'
import DrawCanvas from '../components/DrawingSpace/DrawCanavs'
import LayerMenu from '../components/DrawingSpace/LayerMenu'
import RecoveryDrafts from '../components/DrawingSpace/RecoveryDrafts'

import { useLayers } from '../hook/useLayers'
import { useCanvasPersistence } from '../hook/useCanvasPersistence'
import { useEditSession } from '../hook/useEditSession'
import { useArtworkSync } from '../hook/useArtworkSync'
import { getCanvasErrorMessage } from '../repositories/canvasRepository'

import './DrawingSpace.css'

function ArtworkEditor({ artwork, edit, serverSnapshot }) {
  const navigate = useNavigate()
  const canvasApi = useRef(null)
  const [toolInfo, setToolInfo] = useState({tool: 'pen', color: '#000000'});
  const [toolSizes, setToolSizes] = useState({ pen: 50, eraser: 20 })
  const [penOpacity, setPenOpacity] = useState(100)
  const sizeTool = toolInfo.tool === 'eraser' ? 'eraser' : 'pen'
  const strokeSize = toolSizes[sizeTool]
  const persistence = useCanvasPersistence(artwork, canvasApi, serverSnapshot)
  useArtworkSync(persistence.ready && !serverSnapshot, edit.saveAutomatically)

  const layerState = useLayers(persistence)
  const activeLayer = layerState.layers.find(layer => layer.layerId === layerState.activeId)
  return (
    <div className="drawing-workspace" onDragStart={event => {
      if (!event.target.closest('input, textarea, [contenteditable="true"]')) event.preventDefault()
    }}>
      <ToolPicker f={setToolInfo} onColorDrop={(x, y, color) => canvasApi.current?.fillAt(x, y, color)} />
      <DrawCanvas toolInfo={toolInfo} strokeSize={strokeSize} penOpacity={penOpacity / 100} artwork={artwork} canvasApi={canvasApi} activeLayer={activeLayer} readOnly={!edit.writable}
        onInputError={error => { if (error) console.error(getCanvasErrorMessage(error)) }} {...persistence}/>
      <div className="brush-controls">
        <div className="brush-setting">
          <input type="range" min="1" max="100" value={strokeSize}
            aria-label={sizeTool === 'eraser' ? '지우개 크기' : '브러시 크기'}
            aria-valuetext={`${strokeSize}px`}
            onChange={event => {
              const size = event.currentTarget.valueAsNumber
              setToolSizes(sizes => ({ ...sizes, [sizeTool]: size }))
            }} />
          <span aria-hidden="true">{strokeSize} px</span>
        </div>
        <label className="brush-setting brush-opacity">
          <span>펜 불투명도</span>
          <input type="range" min="0" max="100" value={penOpacity}
            aria-valuetext={`${penOpacity}%`}
            onChange={event => setPenOpacity(event.currentTarget.valueAsNumber)} />
          <span aria-hidden="true">{penOpacity}%</span>
        </label>
      </div>
      {persistence.ready && <LayerMenu {...layerState} getLayerPreview={persistence.getLayerPreview}
        select={id => {
          if (persistence.canDraw()) canvasApi.current?.trackLayerSelection(id)
          layerState.select(id)
        }}
        disabled={persistence.locked || !edit.writable} />}
      <button type="button" className="artwork-list-button" disabled={persistence.blocked}
        onClick={() => navigate('/')}>작품 목록</button>
    </div>
  )
}

export default function DrawingSpace({ artwork, serverSnapshot }) {
  const edit = useEditSession(artwork.uid, artwork.artworkId, Boolean(serverSnapshot))
  if (edit.status === 'checking') return <p className="no-result" role="status">작품 편집 권한 확인 중…</p>
  const takeover = serverSnapshot ? null : edit.takeover
  const otherPending = takeover && takeover.artworkId !== artwork.artworkId
  const drafts = !serverSnapshot && edit.showDrafts
  return <>
    <ArtworkEditor key={edit.canvasEpoch} artwork={artwork} edit={edit} serverSnapshot={serverSnapshot} />
    {(takeover || drafts) && <aside className="canvas-action-prompt">
      {takeover && <>
        <p role="status">{edit.message || (otherPending ? '첫 저장이 끝나지 않은 다른 작품의 세션이 계정 잠금을 사용 중입니다.' : '이전 편집 세션이 사용 중입니다.')}</p>
        <button type="button" disabled={edit.busy} onClick={() => {
          const action = otherPending ? '미완료 작품의 편집 잠금을 반납합니다.' : '이전 편집 권한을 끊고 복구합니다.'
          if (window.confirm(`${action}\n다른 기기에서 서버에 저장하지 않은 그림은 이 브라우저에서 복원할 수 없습니다. 이 브라우저 작업은 먼저 보존하고, 서버 버전이 다르면 복구 초안으로 남깁니다. 계속할까요?`)) {
            edit.recover(takeover)
          }
        }}>{otherPending ? '미완료 잠금 반납' : '편집 세션 복구'}</button>
      </>}
      {drafts && <RecoveryDrafts uid={artwork.uid} artworkId={artwork.artworkId} />}
    </aside>}
  </>
}
