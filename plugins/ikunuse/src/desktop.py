"""IKunUse desktop. All usage data comes from the local, account-filtered Node worker."""
import json
import os
import sys
from datetime import datetime, timezone
from html import escape
from pathlib import Path
from PySide6.QtCore import Qt, QPoint, QRectF, QSize, QProcess, QSettings, QTimer
from PySide6.QtGui import (QCursor, QPainter, QPen, QColor, QFont, QIcon, QPixmap, QLinearGradient,
                           QFontMetrics, QShortcut, QKeySequence, QTransform)
from PySide6.QtSvg import QSvgRenderer
from PySide6.QtWidgets import (QApplication, QWidget, QHBoxLayout, QVBoxLayout, QPushButton, QLabel,
    QListWidget, QListWidgetItem, QStyledItemDelegate, QTableWidget, QTableWidgetItem, QHeaderView,
    QAbstractItemView, QToolTip, QLineEdit, QMenu, QStyle, QFrame, QGraphicsDropShadowEffect, QComboBox,
    QScrollArea, QSizePolicy)

INK, MUTED, BORDER = '#192239', '#69758c', '#e5e9f2'
PURPLE, TEAL, BLUE = '#5954df', '#098877', '#246bcb'
CENTER = Qt.AlignCenter
LEFT, RIGHT = Qt.AlignVCenter | Qt.AlignLeft, Qt.AlignVCenter | Qt.AlignRight
STATES = {'active':'进行中','done':'已完成','interrupted':'已中断','pending':'待核验','unfinished':'未结算','partial':'部分记录'}
UNSETTLED = ('pending','unfinished')
NETWORK={'offline':'同步离线 · 自动重连中','connecting':'正在连接同步服务','config':'请检查本机配对文件',
         'duplicate':'同一设备已连接','dependency':'缺少 ws · 请在项目目录执行 npm ci'}
ICONS = {
    'history':'<path d="M3 12a9 9 0 1 0 2.5-6.2L3 8M3 3v5h5m4-1v5l3 2"/>',
    'pin':'<path d="m14 3 7 7-2 1-4 4v4l-5-5-5-5h4l4-4zM10 14l-7 7"/>',
    'close':'<path d="m6 6 12 12M6 18 18 6"/>',
    'refresh':'<path d="M20 10a8 8 0 1 0-.7 6M20 4v6h-6"/>',
    'down':'<path d="m6 9 6 6 6-6"/>',
    'chat':'<path d="M20 14a4 4 0 0 1-4 4H9l-5 3V7a4 4 0 0 1 4-4h8a4 4 0 0 1 4 4zM8 9h8m-8 4h5"/>',
    'search':'<circle cx="10" cy="10" r="6.7"/><path d="m15 15 6 6"/>',
    'logo':'<path stroke-width="3" d="M6 12v5m6-12v14m6-11v7"/>',
}
def icon(name, color=MUTED):
    data=f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke="{color}" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">{ICONS[name]}</svg>'
    pix=QPixmap(64,64)
    pix.fill(Qt.transparent)
    p=QPainter(pix)
    if name=='logo':
        gradient=QLinearGradient(0,0,60,64)
        gradient.setColorAt(0,QColor('#8374ff'))
        gradient.setColorAt(1,QColor('#4942cc'))
        p.setRenderHint(QPainter.Antialiasing)
        p.setPen(Qt.NoPen)
        p.setBrush(gradient)
        p.drawRoundedRect(QRectF(0,0,64,64),18,18)
    QSvgRenderer(data.encode()).render(p)
    p.end()
    return QIcon(pix)

def font(size, bold=False, numeric=False):
    f=QFont('Segoe UI' if numeric else 'Microsoft YaHei UI')
    f.setPixelSize(size)
    f.setWeight(QFont.DemiBold if bold else QFont.Normal)
    return f

def text(p,x,y,w,h,value,size=13,color=INK,bold=False,align=LEFT,num=False):
    p.setPen(QColor(color))
    p.setFont(font(size,bold,num))
    p.drawText(QRectF(x,y,w,h),align,str(value))

def box(p,x,y,w,h,r,color):
    p.setPen(Qt.NoPen)
    p.setBrush(QColor(color))
    p.drawRoundedRect(QRectF(x,y,w,h),r,r)

def bar(p,x,y,w,value,color):
    box(p,x,y,w,8,4,'#e9edf5')
    if value:
        width=max(3,w*min(100,max(0,value))/100)
        box(p,x,y,width,8,min(4,width/2),color)

def fmt(n):
    return f'{n:,}' if n is not None else '—'

def pct(n):
    return (f'{n:.2f}'.rstrip('0').rstrip('.')+'%') if n is not None else '—'

def points(units):
    return f'{units/1e6:.6f}'.rstrip('0').rstrip('.')

def estimate(s):
    if not s or s.get('units') is None: return '—'
    if not s['units']: return '未归属' if s.get('partial') else '未见下降'
    amount=points(s['units'])
    if len(s.get('periods',[]))>1 or (s.get('startReset') and s.get('endReset') and s['startReset']!=s['endReset']):
        return ('部分合计 ' if s.get('partial') else '跨期合计 ')+amount+' 个百分点'
    prefix='部分 ' if s.get('partial') else '均速≈' if s.get('average') else '≈'
    return prefix+amount+'%'

def weekly_estimate(row):
    if row.get('baseIgnored'): return '本机估算未采纳'
    if row.get('missing'): return '待结算'
    if row.get('upgradeRequired'): return '需升级同步服务'
    if row.get('waiting'): return '待结算'
    return estimate(row.get('allocation'))

def missing_samples(opening,closing,start,end):
    if opening is None and closing is None: return '缺少起止样本。'
    if opening is None: return '缺少起点样本。'
    if closing is None: return '缺少终点样本。'
    if not start or not end: return '缺少重置时间，无法估算。'
    if start!=end: return '跨期缺少同一周期内的成对样本，无法估算。'
    if closing>opening: return '同周期余额回升，无法估算。'
    return '同周期有效样本不足，无法估算。'

def short_estimate(r,data,detail=False):
    if not r: return '—'
    if r.get('baseIgnored'): return '本机估算未采纳'
    if r.get('missing'): return '待结算'
    net=data.get('network') or {}
    if net and net.get('status')!='online':
        return '同步离线' if net.get('status')=='offline' else '等待同步'
    if net.get('shortUpgradeRequired') and 'short' in quota_keys(data): return '需升级同步服务'
    if r['state'] in ('active',*UNSETTLED) or r.get('shortPending') or r.get('shortWaiting'):
        return '本轮或重叠任务尚未结算，等待任务结束或同步。' if detail else '待结算'
    s=r.get('shortAllocation')
    if not s and ((net or data).get('fiveHour') or {}).get('truncated'): return '明细已省略'
    if not s or s.get('unavailable') or s.get('units') is None:
        if not detail: return '缺少样本'
        return missing_samples(r.get('shortOpening'),r.get('shortClosing'),r.get('shortStartReset'),r.get('shortEndReset'))
    value=estimate(s)
    if not detail: return value
    notes=[value]
    if len(s.get('periods',[]))>1: notes.append('跨期累计，分期明细可查')
    if s.get('partial'): notes.append('仅含可归属部分')
    if s.get('average'): notes.append('进度不完整，按均速估算')
    return ' · '.join(notes)

def endpoints(a,b,across=False):
    if a is None and b is None: return '—'
    return pct(a)+('  跨期  ' if across else '  →  ')+pct(b)

def attributed(data):
    weekly=attach_allocations(data,short=False)
    return attach_allocations(weekly,short=True)

def attach_allocations(data,short):
    net=data.get('network') or {}
    if short and net and (net.get('shortUpgradeRequired') or net.get('status')!='online'): return data
    if not short and net.get('upgradeRequired'):
        def label(rows):
            return [dict(r,upgradeRequired=True) for r in rows]
        return dict(data,rows=label(data['rows']),network=dict(net,devices=[
            dict(d,rows=label(d['rows'])) for d in net['devices']]))
    ledger=(net or data).get('fiveHour' if short else 'weekly')
    if not ledger: return data
    pending=list(ledger.get('pending',[]))
    local_pending=not net and 'pending' in ledger
    stale=set()
    cutoff=int(datetime.now().timestamp()*1000)-7*86400000
    if short:
        # A live peer can start before the next ledger containing its pending interval.
        for d in net.get('devices',[]):
            if not d['local']:
                pending.extend((r.get('started') or r['ts'],None) for r in d['rows']
                               if r['state']=='active' and r['ts']>=cutoff)
    for r in data['rows']:
        if r['ts']<cutoff or r.get('baseIgnored'): continue
        start=r.get('segmentStarted') or r.get('started') or r['ts']
        if r['state'] in ('active',*UNSETTLED) or r.get('missing'):
            if not local_pending:
                pending.append((start,r['ts'] if r['state']=='pending' or r.get('missing') else None))
        elif short and r.get('shortPending'):
            pending.extend(r.get('segments') or [(r.get('started') or start,r['ts'])])
        elif net and r['state'] in ('done','interrupted') and r.get('tokens') is not None:
            s=ledger['shares'].get(r['session']+r['turn'])
            if not s or s.get('device')!=ledger.get('local'): continue
            # The quota can arrive before persistence. Compare revisions when available.
            if r.get('revision') or s.get('revision'):
                newer=(r.get('revision') or 0)>(s.get('revision') or 0)
            else:
                newer=r.get('updated',0)>s['end']
            if newer:
                spans=r.get('segments')
                pending.extend(spans or [(r.get('started') or s.get('start') or 0,r['ts'])])
                stale.add(r['session']+r['turn'])
    def attach(r,device):
        if r.get('baseIgnored') or r.get('missing'): return r
        key=r['session']+r['turn']
        if short and key in stale and device==ledger.get('local'): return dict(r,shortWaiting=True)
        s=ledger['shares'].get(key)
        if not s or s.get('device')!=device or r.get('tokens')!=s['tokens']:
            if not short: return r
            s={}
        if r['state'] in UNSETTLED: return r
        start=s.get('start') or r.get('sampled') or r.get('started') or 0
        if short and not s: start=r.get('started') or r['ts']
        spans=s.get('segments') or (short and r.get('segments')) or [(start,s.get('end') or r['ts'])]
        waiting=r['state']=='active' or any(a<end and (b is None or begin<b)
                                             for begin,end in spans for a,b in pending)
        if not short:
            result=dict(r,waiting=True) if waiting else dict(r,allocation=s)
            remote=net and device!=ledger.get('local')
            if remote and s.get('reset') and r['state']!='active' and (r.get('revision') or 0)==(s.get('revision') or 0):
                if r.get('opening') is None and 'opening' in s:
                    result.update(opening=s['opening'],startReset=s['reset'])
                if r.get('closing') is None and 'closing' in s:
                    result.update(closing=s['closing'],endReset=s['reset'])
                opening,closing=result.get('opening'),result.get('closing')
                if (result.get('startReset')==result.get('endReset')==s['reset'] and
                        opening is not None and closing is not None and opening>=closing):
                    result['delta']=round(opening-closing,6)
            return result
        if not s and not waiting: return r
        result=dict(r,shortWaiting=waiting)
        if s and not r.get('shortPending') and r['state']!='active':
            if result.get('shortOpening') is None and 'opening' in s:
                result.update(shortOpening=s['opening'],shortStartReset=s.get('startReset'))
            if result.get('shortClosing') is None and 'closing' in s:
                result.update(shortClosing=s['closing'],shortEndReset=s.get('endReset'))
            if not waiting: result['shortAllocation']=s
        return result
    result=dict(data,rows=[attach(r,ledger.get('local')) for r in data['rows']])
    if net:
        result['network']=dict(net,devices=[dict(d,rows=[attach(r,d['id']) for r in d['rows']]) for d in net['devices']])
    return result

def when(ts, pattern='%m/%d %H:%M'):
    if not ts: return '—'
    try: return datetime.fromtimestamp(ts/1000).strftime(pattern)
    except (ValueError, OverflowError, OSError): return '—'

def context(r):
    if r.get('capacity') and r.get('used') is not None:
        return r['used']*100/r['capacity']

def current_balance(data,key):
    balance=data.get(key)
    if key=='week' and 'left' in data:
        balance=dict(left=data['left'],reset=data.get('weekReset'))
    if not isinstance(balance,dict): return {}
    left=balance.get('left')
    if type(left) not in (int,float) or not 0<=left<=100: return {}
    reset=balance.get('reset')
    if reset is not None and (type(reset) not in (int,float) or not datetime.now().timestamp()<reset<2**53/1000): return {}
    return balance

def quota_keys(data,rows=()):
    layout=data.get('quotaLayout')
    if layout=='week': return ('week',)
    if layout=='dual': return ('short','week')
    # Other plans and older workers follow the available windows and session evidence.
    if not current_balance(data,'short') and not any(
        r.get('shortOpening') is not None or r.get('shortClosing') is not None or r.get('shortAllocation') for r in rows):
        return ('week',)
    if current_balance(data,'week') or any(
        r.get('opening') is not None or r.get('closing') is not None or r.get('allocation') for r in rows):
        return ('short','week')
    return ('short',)

def quotas(data):
    keys=quota_keys(data)
    return [(key,name,current_balance(data,key),color) for key,name,color in
            [('short','5 小时剩余',BLUE),('week','周额度剩余',TEAL)] if key in keys]

def reset_at(balance):
    return when(balance['reset']*1000)+' 重置' if balance.get('reset') else '重置时间未知'

def group(rows):
    result={}
    for row in rows: result.setdefault(row['session'],[]).append(row)
    return result

def session_title(data,key):
    return data.get('sessionNames',{}).get(key) or '会话  '+key[:8]

def session_tip(data,key):
    name=data.get('sessionNames',{}).get(key)
    return '<qt>'+((escape(name)+'<br>') if name else '')+'会话编号 '+escape(key[:8])+'</qt>'

def task_status(r):
    if r.get('baseIgnored'): return '本机估算未采纳'
    if r.get('missing'): return '待结算'
    if r['state']=='synced': return '已同步' if not r.get('observed') else '同步估算'
    if r['state']=='done' and r.get('observed'): return '已估算' if r['observed']==1 else '部分记录'
    return STATES[r['state']]

def session_quota(rows, data):
    if not rows: return ''
    first,last=rows[-1],rows[0]
    start=first.get('opening')
    end=current_balance(data,'week') if last['state']=='active' else {'left':last.get('closing'),'reset':last.get('endReset')}
    if start is None or end.get('left') is None or not first.get('startReset'):
        return '会话期间周额度变化  —'
    if first['startReset']!=end.get('reset'): return '会话跨重置周期'
    if end['left']>start or any(r['state'] in UNSETTLED for r in rows): return '会话期间周额度变化  —'
    return f"会话期间周额度  {pct(start)} → {pct(end['left'])}   ·   降低 {start-end['left']:g} 个百分点"

def button(parent, kind, tip, action, color=MUTED):
    b=QPushButton(parent)
    b.setIcon(icon(kind,color))
    b.setIconSize(QSize(17,17))
    b.setToolTip(tip)
    b.setAccessibleName(tip)
    b.setFixedSize(28,28)
    b.setCursor(Qt.PointingHandCursor)
    b.clicked.connect(action)
    b.setStyleSheet('QPushButton{border:none;border-radius:7px;background:transparent} QPushButton:hover{background:#e8eaf6} QPushButton:pressed{background:#dedffc}')
    return b

def label(value,size=13,color=INK,bold=False):
    widget=QLabel(value)
    widget.setFont(font(size,bold))
    widget.setStyleSheet('color:'+color)
    return widget

class Floating(QWidget):
    SNAP=16

    def __init__(self, app):
        super().__init__()
        self.app=app
        self.pinned=True
        self.fixed=None
        self.edge=None
        self.drag_offset=None
        self.fold_timer=QTimer(self)
        self.fold_timer.setInterval(250)
        self.fold_timer.timeout.connect(self.fold_if_outside)
        version=QApplication.applicationVersion()
        self.setWindowTitle('IKunUse'+(' v'+version if version else '')+' · 用量悬浮窗')
        kind=Qt.Tool if sys.platform=='win32' else Qt.Window
        self.setWindowFlags(kind | Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint)
        self.setAttribute(Qt.WA_QuitOnClose)
        self.setAttribute(Qt.WA_TranslucentBackground)
        self.setFixedSize(362,329)
        self.card=QFrame(self)
        self.card.setGeometry(12,10,338,303)
        self.card.setStyleSheet('QFrame{background:white;border:1px solid #e0e3ef;border-radius:18px}')
        shadow=QGraphicsDropShadowEffect()
        shadow.setOffset(0,3)
        shadow.setBlurRadius(21)
        shadow.setColor(QColor(23,34,67,44))
        self.card.setGraphicsEffect(shadow)
        self.face=QWidget(self)
        self.face.setGeometry(self.card.geometry())
        self.face.paintEvent=self.draw
        self.face.setCursor(Qt.ArrowCursor)
        self.face.setMouseTracking(True)
        self.logo=icon('logo','white')
        self.tab=QPushButton(self)
        self.tab.setFixedSize(54,54)
        self.tab.paintEvent=self.draw_tab
        self.tab.setAccessibleName('展开 IKunUse 用量悬浮窗')
        self.tab.setCursor(Qt.PointingHandCursor)
        self.tab.setStyleSheet('QPushButton{background:transparent;border:none}')
        self.tab.clicked.connect(self.expand)
        self.tab.hide()
        if version:
            badge=QLabel('v'+version,self.face)
            badge.setFont(font(11,True,True))
            badge.setGeometry(119,16,41,20)
            badge.setAlignment(CENTER)
            badge.setStyleSheet('background:#efefff;color:#524cd5;border-radius:6px')
            badge.setToolTip(badge.text())
            badge.setText(badge.fontMetrics().elidedText(badge.text(),Qt.ElideRight,badge.width()-4))
        button(self.face,'history','按会话查看历史用量',self.open_history).move(225,11)
        self.pin=button(self.face,'pin','取消置顶',self.toggle_pin,PURPLE)
        self.pin.move(257,11)
        button(self.face,'close','关闭悬浮窗',self.close).move(289,11)
        self.session=QPushButton(self.face)
        self.session.setGeometry(14,265,144,30)
        self.session.setStyleSheet('QPushButton{border:none;color:#58617b;text-align:left;padding-left:5px;border-radius:6px} QPushButton:hover{background:#f2f4fb}')
        self.session.setFont(font(12))
        self.session.setLayoutDirection(Qt.RightToLeft)
        self.session.setIcon(icon('down'))
        self.session.setIconSize(QSize(14,14))
        self.session.setCursor(Qt.PointingHandCursor)
        self.session.clicked.connect(self.select_session)
        self.session.setToolTip('切换会话，或自动跟随最新任务')
        self.session_menu=QMenu(self)
        self.session_menu.setToolTipsVisible(True)
        self.refresh=button(self.face,'refresh','立即刷新账户额度',app.refresh)
        self.refresh.move(292,266)
        self.controls=[(w,w.geometry()) for w in self.face.children() if isinstance(w,QWidget)]
        self.restore()
        self.redraw()

    def restore(self):
        settings=QSettings()
        edge=settings.value('dockEdge')
        anchor=settings.value('dockAnchor')
        if edge in ('left','right','top','bottom') and isinstance(anchor,QPoint) and QApplication.screenAt(anchor):
            self.edge,self.anchor=edge,anchor
            self.place(True)
            return
        area=QApplication.primaryScreen().availableGeometry()
        pos=settings.value('position')
        if pos and any(s.availableGeometry().contains(pos+self.rect().center()) for s in QApplication.screens()):
            self.move(pos)
        else: self.move(area.right()-self.width()-10,area.top()+38)

    def place(self,folded):
        self.tab.setVisible(folded)
        self.face.setVisible(not folded)
        self.card.setVisible(not folded)
        self.setFixedSize(self.tab.size() if folded else self.card.size()+QSize(24,26))
        if not self.edge or self.drag_offset is not None: return
        screen=QApplication.screenAt(self.anchor) or self.screen()
        area=screen.availableGeometry()
        rect=self.rect()
        rect.moveCenter(self.anchor)
        rect.moveLeft(max(area.left(),min(rect.left(),area.right()-rect.width()+1)))
        rect.moveTop(max(area.top(),min(rect.top(),area.bottom()-rect.height()+1)))
        pad=3 if folded else 0
        if self.edge=='left': rect.moveLeft(area.left()+pad)
        elif self.edge=='right': rect.moveRight(area.right()-pad)
        elif self.edge=='top': rect.moveTop(area.top()+pad)
        else: rect.moveBottom(area.bottom()-pad)
        self.move(rect.topLeft())

    def expand(self):
        if self.edge and not self.tab.isHidden():
            self.place(False)
            self.fold_timer.start()

    def enterEvent(self,event):
        self.expand()
        super().enterEvent(event)

    def fold_if_outside(self):
        if self.drag_offset is not None or QApplication.activePopupWidget() or self.geometry().contains(QCursor.pos()):
            return
        self.fold_timer.stop()
        self.place(True)

    def mousePressEvent(self,event):
        if event.button()==Qt.LeftButton and self.tab.isHidden():
            self.dragging=False
            self.drag_offset=event.globalPosition().toPoint()-self.pos()

    def mouseMoveEvent(self,event):
        if self.drag_offset is None or not event.buttons() & Qt.LeftButton: return
        pos=event.globalPosition().toPoint()-self.drag_offset
        if not self.dragging and (pos-self.pos()).manhattanLength()<4: return
        self.dragging=True
        self.move(pos)

    @classmethod
    def dock_edge(cls,rect,area):
        # Keep room to undock even when display scaling leaves little free space.
        distances={}
        for first,last,gap,offset in [
                ('left','right',area.width()-rect.width(),rect.left()-area.left()),
                ('top','bottom',area.height()-rect.height(),rect.top()-area.top())]:
            if gap<2: continue
            threshold=min(cls.SNAP,(gap-2)//2)
            if offset<=threshold: distances[first]=offset
            if gap-offset<=threshold: distances[last]=gap-offset
        return min(distances,key=distances.get,default=None)

    def mouseReleaseEvent(self,event):
        if event.button()!=Qt.LeftButton or self.drag_offset is None: return
        self.drag_offset=None
        if not self.dragging: return
        self.dragging=False
        self.fold_timer.stop()
        screen=QApplication.screenAt(event.globalPosition().toPoint()) or self.screen()
        area=screen.availableGeometry()
        rect=self.geometry()
        self.edge=self.dock_edge(rect,area)
        self.anchor=rect.intersected(area).center()
        self.place(bool(self.edge))
        self.save_position()

    def save_position(self):
        settings=QSettings()
        if self.edge:
            settings.setValue('dockEdge',self.edge)
            settings.setValue('dockAnchor',self.anchor)
        else:
            settings.remove('dockEdge')
            settings.remove('dockAnchor')
            settings.setValue('position',self.pos())

    def toggle_pin(self):
        self.pinned=not self.pinned
        self.setWindowFlag(Qt.WindowStaysOnTopHint,self.pinned)
        # Qt resets this attribute when the tool window flags change.
        self.setAttribute(Qt.WA_QuitOnClose)
        self.pin.setIcon(icon('pin',PURPLE if self.pinned else MUTED))
        self.pin.setToolTip('取消置顶' if self.pinned else '窗口置顶')
        self.show()

    def closeEvent(self,event):
        self.fold_timer.stop()
        self.drag_offset=None
        if self.edge: self.place(True)
        self.save_position()
        super().closeEvent(event)

    def active(self):
        return self.fixed if self.fixed in self.app.sessions else next(iter(self.app.sessions),None)

    def current_row(self):
        rows=self.app.sessions.get(self.active())
        return rows[0] if rows else {}

    def select_session(self):
        menu=self.session_menu
        for key in [None,*self.app.sessions]:
            title='自动跟随最新任务'
            if key:
                name=session_title(self.app.data,key)
                name=menu.fontMetrics().elidedText(name,Qt.ElideRight,min(460,self.screen().availableGeometry().width()//2))
                title=f'{name}    {when(self.app.sessions[key][0]["ts"])}'
            a=menu.addAction(title.replace('&','&&'))
            if key: a.setToolTip(session_tip(self.app.data,key))
            a.setCheckable(True)
            a.setChecked(key==self.fixed)
            a.triggered.connect(lambda checked=False,k=key:self.choose(k))
        try:
            menu.exec(self.session.mapToGlobal(self.session.rect().bottomLeft()))
        finally:
            menu.clear()

    def choose(self,k):
        self.fixed=k
        self.redraw()

    def open_history(self):
        self.app.history.open(self.active())

    def redraw(self):
        k=self.active()
        data=self.app.data
        net=data.get('network')
        row=self.current_row()
        self.meters=quotas(data)
        self.estimates={'short':short_estimate(row,data),'week':weekly_estimate(row)}
        self.peers=[d for d in (net or {}).get('devices',[]) if not d['local'] and d['online']]
        self.peers.sort(key=lambda d:-d['active'])
        peers=min(3,len(self.peers))
        extra=36+peers*25 if net else 0
        dual=len(self.meters)==2
        area=self.screen().availableGeometry()
        self.compact=329+80*dual+extra>area.height()
        if self.compact:
            extra=24+peers*20 if net else 0
        footer_y=193+59*dual if self.compact else 265+80*dual
        height=footer_y+(35 if self.compact else 38)+extra
        # Leave room to drag the window off either edge even at high display scaling.
        self.scale=min(1,(area.width()-36)/338,(area.height()-29)/height)
        size=QSize(338,height)*self.scale
        if self.card.size()!=size or getattr(self,'footer_y',None)!=footer_y:
            self.footer_y=footer_y
            transform=QTransform.fromScale(self.scale,self.scale)
            for w,rect in self.controls:
                if w in (self.refresh,self.session): rect=rect.translated(0,self.footer_y-265)
                scaled=transform.mapRect(rect)
                if isinstance(w,QPushButton) and w!=self.session:
                    w.setFixedSize(scaled.size())
                    w.setIconSize(QSize(17,17)*self.scale)
                w.setGeometry(scaled)
                if w==self.session: w.setFont(font(round(12*self.scale)))
                if isinstance(w,QLabel):
                    w.setFont(font(round(11*self.scale),True,True))
                    w.setText(w.fontMetrics().elidedText(w.toolTip(),Qt.ElideRight,w.width()-4))
            self.card.resize(size)
            self.face.resize(self.card.size())
            if self.tab.isHidden():
                self.place(False)
                if not self.edge and self.drag_offset is None:
                    self.move(max(area.left(),min(self.x(),area.right()-self.width()+1)),
                              max(area.top(),min(self.y(),area.bottom()-self.height()+1)))
        title=session_title(data,k) if k else '暂无会话'
        if k and self.fixed==k: title='固定 · '+title
        width=self.session.width()-self.session.iconSize().width()-16
        self.session.setText(self.session.fontMetrics().elidedText(title,Qt.ElideRight,width).replace('&','&&'))
        self.session.setAccessibleName(title)
        self.session.setToolTip(session_tip(data,k) if k else '切换会话，或自动跟随最新任务')
        ctx='上下文占用 '+pct(context(row))
        self.tab.setAccessibleDescription('，'.join([name+' '+pct(b.get('left')) for _,name,b,_ in reversed(self.meters)]+[ctx]))
        self.face.setAccessibleDescription('，'.join([ctx]+[
            f"{name} {pct(b.get('left'))}，{reset_at(b)}，本轮估算 {self.estimates[key]}" for key,name,b,_ in self.meters]))
        self.tab.update()
        self.face.update()

    def draw_tab(self,event):
        p=QPainter(self.tab)
        p.setRenderHint(QPainter.Antialiasing)
        p.setPen(Qt.NoPen)
        p.setBrush(Qt.white)
        p.drawEllipse(QRectF(self.tab.rect()))
        p.setBrush(Qt.NoBrush)
        rings=[(b.get('left'),color) for _,_,b,color in reversed(self.meters)]
        rings.append((context(self.current_row()),PURPLE))
        for i,(value,color) in enumerate(rings):
            inset=3+5.5*i
            ring=QRectF(self.tab.rect()).adjusted(inset,inset,-inset,-inset)
            if value is None:
                p.setPen(QPen(QColor('#bac3d5'),2,Qt.DashLine,Qt.FlatCap))
                p.drawEllipse(ring)
                continue
            p.setPen(QPen(QColor('#e3e8f1'),3.5))
            p.drawEllipse(ring)
            if value>0:
                # Rounded ends would close the gap before the meter reaches 100%.
                cap=Qt.RoundCap if 3<value<97 else Qt.FlatCap
                p.setPen(QPen(QColor(color),3.5,Qt.SolidLine,cap))
                if value>=100: p.drawEllipse(ring)
                else: p.drawArc(ring,90*16,-round(360*16*value/100))
        margin=19 if len(rings)==3 else 14
        self.logo.paint(p,margin,margin,54-2*margin,54-2*margin)
        p.end()

    def draw(self,event):
        p=QPainter(self.face)
        p.setRenderHint(QPainter.Antialiasing)
        p.scale(self.scale,self.scale)
        data=self.app.data
        r=self.current_row()
        self.logo.paint(p,20,15,23,23)
        text(p,51,10,68,32,'IKunUse',17,INK,True,num=True)
        status=task_status(r) if r else ('连接中' if not data else '无数据')
        box(p,168,23,7,7,4,TEAL if r else '#efa343')
        text(p,180,15,45,22,status,11,MUTED)
        compact=self.compact
        y=41 if compact else 52
        text(p,20,y,145,20,'本轮用量  /  token',12,MUTED)
        text(p,174,y,143,20,'占账户累计（估算）' if r.get('state')=='active' else '占账户累计',12,MUTED,align=RIGHT)
        n=fmt(r.get('tokens'))
        size=28
        while size>14 and QFontMetrics(font(size,True,True)).horizontalAdvance(n)>164: size-=1
        text(p,19,y+18,168,37,n,size,INK,True,num=True)
        text(p,187,y+19,131,36,r.get('share') or '—',19,PURPLE,True,RIGHT,True)
        y=93 if compact else 118
        ctx=context(r)
        text(p,20,y,72,21,'上下文占用',13,INK,True)
        text(p,98,y,154,21,fmt(r.get('used'))+' / '+fmt(r.get('capacity')),11,MUTED)
        text(p,252,y,65,21,pct(ctx),14,PURPLE,True,RIGHT,True)
        bar(p,20,y+(22 if compact else 30),297,ctx,PURPLE)
        y=130 if compact else 178
        for key,title,balance,color in self.meters:
            text(p,20,y,72,21,title,13,INK,True)
            text(p,98,y,154,21,reset_at(balance) if balance else '',11,MUTED)
            text(p,252,y,65,21,pct(balance.get('left')),14,color,True,RIGHT,True)
            bar(p,20,y+(22 if compact else 30),297,balance.get('left'),color)
            line=y+(31 if compact else 45)
            text(p,20,line,104,23,'本轮 5 小时估算' if key=='short' else '本轮周额度估算',12,MUTED)
            text(p,124,line,193,23,self.estimates[key],13,color,True,RIGHT)
            y+=59 if compact else 80
        p.translate(0,self.footer_y)
        box(p,20,-4 if compact else -10,297,1,0,BORDER)
        footer=data.get('error') or (when(data['checked'],'%H:%M:%S')+' 更新' if data.get('checked') else '正在读取额度')
        text(p,159,2,129,25,footer,11,MUTED,align=RIGHT)
        net=data.get('network')
        if net:
            p.translate(0,30 if compact else 35)
            box(p,20,0,297,1,0,BORDER)
            y=2 if compact else 6
            if net['status']!='online':
                text(p,20,y,297,23,NETWORK.get(net['status'],'同步不可用'),12,MUTED)
            else:
                text(p,20,y,147,23,f"在线设备  {net['online']}",12,TEAL,True)
                text(p,160,y,157,23,f"进行中  {net['active']}  个任务",12,PURPLE,True,RIGHT)
                for i,d in enumerate(self.peers[:3]):
                    y=24+20*i if compact else 31+25*i
                    name=d['name'][:6]+' · '+d['id'][:4]
                    text(p,20,y,120,21,name,11,INK)
                    tasks=[r for r in d['rows'] if r['state']=='active']
                    total=sum(r['tokens'] for r in tasks) if all(r['tokens'] is not None for r in tasks) else None
                    usage=f"{d['active']} 进行中 · {fmt(total)}" if tasks else '7天 · '+fmt(d['tokens'])
                    text(p,140,y,177,21,usage+' token',11,MUTED,align=RIGHT)
        p.end()

class Sessions(QStyledItemDelegate):
    def sizeHint(self,opt,index): return QSize(181,69)
    def paint(self,p,opt,index):
        p.save()
        p.setRenderHint(QPainter.Antialiasing)
        p.translate(opt.rect.topLeft())
        w=opt.rect.width()
        active=bool(opt.state & QStyle.State_Selected)
        _,ts,n=index.data(Qt.UserRole)
        if active or opt.state & QStyle.State_MouseOver:
            box(p,0,2,w,63,10,'#e9e9ff' if active else '#edf0f7')
        count=f'{n} 轮'
        right=QFontMetrics(font(12)).horizontalAdvance(count)+3
        width=max(0,w-right-34)
        name=QFontMetrics(font(14,True)).elidedText(index.data(),Qt.ElideRight,width)
        text(p,13,7,width,23,name,14,PURPLE if active else INK,True)
        text(p,w-right-13,9,right,21,count,12,PURPLE if active else MUTED,align=RIGHT)
        text(p,14,31,165,24,when(ts,'%Y/%m/%d   %H:%M'),12,MUTED,num=True)
        p.restore()

class Chart(QWidget):
    def __init__(self, history):
        super().__init__()
        self.history=history
        self.setMouseTracking(True)
        self.setFixedHeight(137)
        self.setCursor(Qt.PointingHandCursor)

    def paintEvent(self,e):
        p=QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        rows=self.history.rows
        if not rows:
            text(p,0,0,self.width(),120,'暂无可展示的用量',13,MUTED,align=CENTER)
            return
        w=self.width()
        peak=max((r.get('tokens') or 0 for r in rows),default=0)
        for i in range(3):
            y=14+i*46
            text(p,0,y-9,83,18,fmt(round(peak*(1-i/2))),11,MUTED,align=RIGHT,num=True)
            box(p,96,y,w-96,1,0,BORDER)
        step=(w-96)/len(rows)
        width=min(32,max(1,step*.7))
        for i,r in enumerate(reversed(rows)):
            x=96+(i+.5)*step-width/2
            tokens=r.get('tokens')
            height=max(2,(tokens or 0)/max(1,peak)*92)
            selected=len(rows)-1-i==self.history.table.currentRow()
            box(p,x,106-height,width,height,min(width/3,4,height/2), '#cbd1db' if tokens is None else PURPLE if selected else '#aaa7fa')
            if i==len(rows)-1 or (i%max(1,(len(rows)+7)//8)==0 and (len(rows)-1-i)*step>52):
                text(p,min(w-51,96+(i+.5)*step-25),110,50,24,'#'+str(i+1),11,MUTED,align=CENTER,num=True)

    def index(self,e):
        return len(self.history.rows)-1-int((e.position().x()-96)*len(self.history.rows)/max(1,self.width()-96)) if e.position().x()>=96 else -1

    def mouseMoveEvent(self,e):
        i=self.index(e)
        if 0<=i<len(self.history.rows):
            r=self.history.rows[i]
            QToolTip.showText(e.globalPosition().toPoint(),f'第 {len(self.history.rows)-i} 轮    {when(r["ts"])}\n{fmt(r.get("tokens"))} token     {r.get("share") or "—"}',self)

    def mousePressEvent(self,e):
        i=self.index(e)
        if 0<=i<len(self.history.rows):
            self.history.table.selectRow(i)
            self.history.table.scrollToItem(self.history.table.item(i,0))

class Quota(QWidget):
    def __init__(self,history):
        super().__init__()
        self.history=history
        self.setFixedHeight(100)

    def redraw(self):
        self.meters=quotas(self.history.app.data)
        self.setAccessibleDescription('，'.join(
            f"{name} {pct(b.get('left'))}，{reset_at(b)}" for _,name,b,_ in self.meters))
        self.update()

    def paintEvent(self,e):
        p=QPainter(self)
        p.setRenderHint(QPainter.Antialiasing)
        w=self.width()
        box(p,0,0,w,100,15,'#f5f6fc')
        dual=len(self.meters)>1
        split=int(w*(.36 if dual else .46))
        tokens=[r['tokens'] for r in self.history.rows if r.get('tokens') is not None and r['state'] not in UNSETTLED]
        text(p,21,13,split-25,22,'本会话可见轮次  /  token' if self.history.remote else '本会话已记录用量  /  token',12,MUTED)
        amount=fmt(sum(tokens)) if tokens else '—'
        size=26
        while size>14 and QFontMetrics(font(size,True,True)).horizontalAdvance(amount)>split-25: size-=1
        text(p,20,37,split-25,35,amount,size,INK,True,num=True)
        pending=sum(r['state'] in UNSETTLED or bool(r.get('missing')) for r in self.history.rows)
        text(p,21,71,split-25,19,f'共 {len(self.history.rows)} 轮 · {len(tokens)} 轮计入'+(f' · {pending} 轮未结算' if pending else ''),11,MUTED)
        width=(w-split)/len(self.meters)
        pad=13 if width<225 else 24
        for i,(_,name,balance,color) in enumerate(self.meters):
            x=split+i*width
            box(p,x,16,1,68,0,'#dfe3ef')
            value=pct(balance.get('left'))
            text(p,x+pad,12,width-2*pad,23,name if dual else '当前'+name,13,INK,True)
            text(p,x+pad,10,width-2*pad,27,value,16 if width<200 else 19,color,True,RIGHT,True)
            bar(p,x+pad,47,width-2*pad,balance.get('left'),color)
            text(p,x+pad,65,width-2*pad,21,reset_at(balance),11,MUTED)

class TaskTable(QTableWidget):
    def resizeEvent(self,event):
        super().resizeEvent(event)
        self.fit()

    def fit(self):
        if not hasattr(self,'widths'): return
        extra=max(0,self.viewport().width()-sum(self.widths))//2
        for i,width in enumerate(self.widths):
            if width: self.setColumnWidth(i,width+(extra if i in (2,3) else 0))

class History(QWidget):
    def __init__(self,app):
        super().__init__()
        if sys.platform=='win32':
            self.setWindowFlags(Qt.Tool | Qt.WindowTitleHint | Qt.WindowSystemMenuHint |
                                Qt.WindowMaximizeButtonHint | Qt.WindowCloseButtonHint)
            self.setAttribute(Qt.WA_QuitOnClose)
        self.app=app
        self.rows=[]
        self.current=None
        self.setWindowTitle('IKunUse · 用量历史')
        area=self.screen().availableSize()-QSize(12,44)
        self.resize(QSize(1100,748).boundedTo(area))
        self.setMinimumSize(QSize(810,610).boundedTo(area))
        self.setStyleSheet('QWidget{background:white;color:#192239} QScrollBar:vertical{background:transparent;width:7px} QScrollBar::handle:vertical{background:#d6daea;min-height:30px;border-radius:3px} QScrollBar::add-line:vertical,QScrollBar::sub-line:vertical{height:0}'
                           'QScrollBar:horizontal{background:#f6f7fb;height:8px} QScrollBar::handle:horizontal{background:#c4cce0;min-width:30px;border-radius:4px} QScrollBar::add-line:horizontal,QScrollBar::sub-line:horizontal{width:0}')
        viewport=QScrollArea()
        viewport.setFrameShape(QFrame.NoFrame)
        viewport.setWidgetResizable(True)
        content=QWidget()
        content.setMinimumSize(800,590)
        viewport.setWidget(content)
        layout=QVBoxLayout(self)
        layout.setContentsMargins(0,0,0,0)
        layout.addWidget(viewport)
        body=QHBoxLayout(content)
        body.setContentsMargins(0,0,0,0)
        body.setSpacing(0)
        side=QWidget()
        side.setFixedWidth(230)
        side.setStyleSheet('QWidget{background:#f7f8fc}')
        body.addWidget(side)
        col=QVBoxLayout(side)
        col.setContentsMargins(15,23,15,15)
        col.setSpacing(12)
        top=QHBoxLayout()
        mark=QLabel()
        mark.setPixmap(icon('logo','white').pixmap(28,28))
        top.addSpacing(6)
        top.addWidget(mark)
        top.addSpacing(4)
        top.addWidget(label('IKunUse',19,INK,True))
        top.addStretch()
        col.addLayout(top)
        col.addSpacing(10)
        self.device_status=label('',12,MUTED,True)
        self.device_status.setWordWrap(True)
        self.device_status.setToolTip('在线数包含本机，进行中任务按会话和轮次去重。')
        col.addWidget(self.device_status)
        self.source=QComboBox()
        self.source.setAccessibleName('按设备查看会话')
        self.source.setFont(font(12))
        self.source.setStyleSheet('QComboBox{border:1px solid #dfe3ef;border-radius:8px;padding:7px;color:#424b63;background:white} QComboBox::drop-down:disabled{border:none;width:0}')
        self.source.currentIndexChanged.connect(self.change_device)
        col.addWidget(self.source)
        self.sessions={}
        self.remote=None
        self.search=QLineEdit()
        self.search.setPlaceholderText('搜索会话名或编号')
        self.search.setClearButtonEnabled(True)
        self.search.addAction(icon('search'),QLineEdit.LeadingPosition)
        self.search.setStyleSheet('QLineEdit{border:1px solid #dfe3f0;border-radius:9px;background:white;padding:7px;color:#424b63} QLineEdit:focus{border-color:#8782ea}')
        self.search.textChanged.connect(self.filter)
        col.addWidget(self.search)
        self.count=label('',12,MUTED,True)
        col.addWidget(self.count)
        self.list=QListWidget()
        self.list.setStyleSheet('QListWidget{border:none;outline:none}')
        self.list.setItemDelegate(Sessions(self.list))
        self.list.setVerticalScrollMode(QAbstractItemView.ScrollPerPixel)
        self.list.setMouseTracking(True)
        self.list.currentItemChanged.connect(self.choose)
        col.addWidget(self.list)
        self.scope=label('',11,MUTED)
        self.scope.setWordWrap(True)
        col.addWidget(self.scope)
        main=QVBoxLayout()
        body.addLayout(main,1)
        main.setContentsMargins(27,22,27,18)
        main.setSpacing(12)
        title=QHBoxLayout()
        self.heading=label('用量历史',20,INK,True)
        self.heading.setTextFormat(Qt.PlainText)
        self.heading.setSizePolicy(QSizePolicy.Ignored,QSizePolicy.Preferred)
        self.heading.resizeEvent=lambda event:self.update_heading()
        title.addWidget(self.heading,1)
        self.stamp=label('',12,MUTED)
        title.addWidget(self.stamp)
        title.addWidget(button(self,'refresh','立即刷新账户额度',app.refresh))
        floating=QPushButton(' 显示悬浮窗 ')
        floating.setCursor(Qt.PointingHandCursor)
        floating.clicked.connect(app.show_float)
        floating.setStyleSheet('QPushButton{background:#efefff;color:#524cd5;font-weight:600;border:0;border-radius:8px;padding:8px} QPushButton:hover{background:#e4e3ff}')
        title.addWidget(floating)
        main.addLayout(title)
        self.quota=Quota(self)
        main.addWidget(self.quota)
        main.addSpacing(1)
        trend=QHBoxLayout()
        self.trend_title=label('逐轮消耗   /   token',14,INK,True)
        trend.addWidget(self.trend_title)
        trend.addStretch()
        self.period=label('',12,MUTED)
        self.period.setToolTip('会话首轮采样到末轮之间的账户变化，含其他设备和会话，不能归为本会话独用。')
        trend.addWidget(self.period)
        main.addLayout(trend)
        self.chart=Chart(self)
        main.addWidget(self.chart)
        self.periods=QTableWidget(0,3)
        self.periods.setHorizontalHeaderLabels(['5 小时重置时间','本轮估算','同周期未归属'])
        self.periods.horizontalHeader().setSectionResizeMode(QHeaderView.Stretch)
        self.periods.verticalHeader().hide()
        self.periods.setFixedHeight(self.chart.height())
        self.periods.setEditTriggers(QAbstractItemView.NoEditTriggers)
        self.periods.setSelectionBehavior(QAbstractItemView.SelectRows)
        self.periods.hide()
        main.addWidget(self.periods)
        detail=QHBoxLayout()
        detail.addWidget(label('任务明细',15,INK,True))
        detail.addStretch()
        self.periods_button=QPushButton('查看 5 小时分期')
        self.periods_button.setCheckable(True)
        self.periods_button.setCursor(Qt.PointingHandCursor)
        self.periods_button.setStyleSheet('QPushButton{color:'+BLUE+';border:none;font-size:12px;padding:2px 5px} QPushButton:hover{background:#eef5ff}')
        self.periods_button.toggled.connect(self.show_periods)
        detail.addWidget(self.periods_button)
        main.addLayout(detail)
        self.table=TaskTable(0,10)
        t=self.table
        t.setHorizontalHeaderLabels(['轮次','时间','消耗 token','占账户累计','上下文','周剩余 · 起 → 止','周额度估算','状态',
                                     '5 小时剩余 · 起 → 止','5 小时估算'])
        t.horizontalHeader().moveSection(7,9)
        t.setEditTriggers(QAbstractItemView.NoEditTriggers)
        t.setSelectionBehavior(QAbstractItemView.SelectRows)
        t.setSelectionMode(QAbstractItemView.SingleSelection)
        t.setVerticalScrollMode(QAbstractItemView.ScrollPerPixel)
        t.setHorizontalScrollMode(QAbstractItemView.ScrollPerPixel)
        t.verticalHeader().hide()
        t.verticalHeader().setDefaultSectionSize(39)
        t.horizontalHeader().setFixedHeight(34)
        t.horizontalHeader().setHighlightSections(False)
        t.horizontalHeader().setSectionResizeMode(QHeaderView.Fixed)
        t.setShowGrid(False)
        t.setFrameShape(QFrame.NoFrame)
        t.setMinimumHeight(96)
        t.setSizePolicy(QSizePolicy.Expanding,QSizePolicy.Ignored)
        t.setStyleSheet('QTableWidget{border:none;outline:none;selection-color:#433bc1;selection-background-color:#efefff} QTableWidget::item{border-bottom:1px solid #eff1f7;padding:0 2px} QTableWidget::item:selected{background:#efefff;color:#433bc1} QHeaderView::section{background:#f6f7fb;color:#69758c;border:0;font-size:12px}')
        self.periods.setStyleSheet(t.styleSheet())
        self.periods.setShowGrid(False)
        t.currentCellChanged.connect(self.detail)
        main.addWidget(t,1)
        self.note=label('',12,MUTED)
        self.note.setWordWrap(True)
        self.note.setMinimumHeight(38)
        main.addWidget(self.note)
        QShortcut(QKeySequence('Ctrl+F'),self,activated=self.search.setFocus)

    def open(self,k):
        self.source.setCurrentIndex(0)
        self.search.clear()
        self.current=k
        self.redraw()
        self.show()
        self.raise_()
        self.activateWindow()

    def reset_selection(self):
        self.source.hidePopup()
        self.source.blockSignals(True)
        self.source.setCurrentIndex(0)
        self.source.blockSignals(False)
        self.search.blockSignals(True)
        self.search.setText('')  # Discard the previous account's undo history too.
        self.search.blockSignals(False)
        self.current=None
        self.rows=[]
        self.periods_button.setChecked(False)

    def redraw(self):
        d=self.app.data
        self.stamp.setText(d.get('error') or (when(d['checked'],'%H:%M:%S')+' 额度更新' if d.get('checked') else '正在读取额度'))
        net=d.get('network') or {}
        online=net.get('status')=='online'
        if online:
            status=f"在线设备  {net['online']} 台  ·  进行中 {net['active']} 项"
            if net.get('upgradeRequired'): status+='\n请升级同步服务至 2.0.0'
            if net.get('shortUpgradeRequired') and 'short' in quota_keys(d):
                status+='\n5 小时估算需升级服务至 2.1.0'
        else:
            status=NETWORK.get(net.get('status'),'仅本机记录' if d else '正在读取设备状态')
        self.device_status.setText(status)
        self.device_status.setStyleSheet('color:'+(TEAL if online else MUTED))
        devices=net.get('devices',[]) if online else []
        local=next((p for p in devices if p['local']),None)
        devices=sorted(devices,key=lambda p:(not p['local'],not p['online']))
        options=[] if local else [('本机记录',None)]
        for p in devices:
            prefix='本机' if p['local'] else '在线' if p['online'] else '离线'
            options.append((prefix+' · '+p['name'][:6]+' · '+p['id'][:6],None if p['local'] else p['id']))
        if options!=[(self.source.itemText(i),self.source.itemData(i)) for i in range(self.source.count())]:
            previous=self.source.currentData()
            self.source.blockSignals(True)
            self.source.clear()
            for name,uid in options: self.source.addItem(name,uid)
            self.source.setCurrentIndex(max(0,self.source.findData(previous)))
            self.source.blockSignals(False)
        self.source.setEnabled(len(options)>1)
        self.remote=next((p for p in devices if p['id']==self.source.currentData()),None)
        selected=self.remote or local
        self.source.setToolTip(selected['name']+' · '+selected['id'][:8] if selected else '本机记录')
        self.sessions=group(self.remote['rows']) if self.remote else self.app.sessions
        self.scope.setText(('近 7 天已同步 '+fmt(self.remote['tokens'])+' token\n显示全局最近 100 轮中的该设备记录及实时任务') if self.remote else '  本机记录  ·  按最近活动排序')
        self.filter()

    def change_device(self):
        self.current=None
        self.search.clear()
        self.redraw()

    def filter(self):
        q=self.search.text().strip().casefold()
        ls=self.list
        old=ls.verticalScrollBar().value()
        ls.blockSignals(True)
        ls.clear()
        selected=0
        for k,rows in self.sessions.items():
            name=session_title(self.app.data,k)
            if q not in k and q not in name.casefold(): continue
            item=QListWidgetItem(name)
            item.setToolTip(session_tip(self.app.data,k))
            item.setData(Qt.UserRole,(k,rows[0]['ts'],len(rows)))
            if k==self.current: selected=ls.count()
            ls.addItem(item)
        self.count.setText('  会话   '+str(ls.count()))
        ls.setCurrentRow(selected)
        if self.current and ls.currentItem() and ls.currentItem().data(Qt.UserRole)[0]==self.current:
            ls.verticalScrollBar().setValue(old)
            ls.scrollToItem(ls.currentItem())
        ls.blockSignals(False)
        self.choose(ls.currentItem())

    def update_heading(self):
        k=self.current
        title=session_title(self.app.data,k) if k else '用量历史'
        self.heading.setAccessibleName(title)
        self.heading.setToolTip(session_tip(self.app.data,k) if k else '')
        self.heading.setText(self.heading.fontMetrics().elidedText(title,Qt.ElideRight,self.heading.width()))

    def choose(self,item):
        k=item.data(Qt.UserRole)[0] if item else None
        t=self.table
        old=t.currentRow()
        keep=self.rows[old]['turn'] if k==self.current and 0<=old<len(self.rows) else None
        offset=t.horizontalScrollBar().value() if keep else 0
        self.current=k
        self.update_heading()
        rows=self.sessions.get(k,[])
        d=self.app.data
        net=d.get('network') or {}
        keys=quota_keys(d,rows)
        show_short,show_week='short' in keys,'week' in keys
        if self.remote:
            remote=dict(self.remote,quotaLayout=d.get('quotaLayout'))
            snapshots=[('5 小时 ' if key=='short' else '周 ')+pct(balance.get('left'))
                       for key,_,balance,_ in quotas(remote)]
            self.period.setText('该设备剩余快照  '+'  ·  '.join(snapshots))
        else:
            self.period.setText(session_quota(rows,d) if show_week else '')
        self.quota.redraw()
        display=(keys,'short' in quota_keys(d),net.get('status'),net.get('shortUpgradeRequired'),
                 ((net or d).get('fiveHour') or {}).get('truncated'))
        if rows and rows==self.rows and display==self.display:
            self.detail()
            return
        self.display=display
        self.rows=rows
        t.blockSignals(True)
        t.setUpdatesEnabled(False)
        t.clearContents()
        for j in (5,6): t.setColumnHidden(j,not show_week)
        for j in (8,9): t.setColumnHidden(j,not show_short)
        t.widths=[36,87,76,77,56,102,76,58,121,83] if show_short else [45,98,94,94,70,114,108,67,0,0]
        if not show_week: t.widths[5:7]=[0,0]
        t.setRowCount(len(rows))
        sel=0
        for i,r in enumerate(rows):
            if r['turn']==keep: sel=i
            values=[f'#{len(rows)-i}',when(r['ts']),fmt(r.get('tokens')),r.get('share') or '—',pct(context(r)),
                    endpoints(r.get('opening'),r.get('closing')),weekly_estimate(r),task_status(r)]
            if show_short:
                start,end=r.get('shortStartReset'),r.get('shortEndReset')
                across=start and end and start!=end
                values.extend([endpoints(r.get('shortOpening'),r.get('shortClosing'),across),short_estimate(r,d)])
            for j,val in enumerate(values):
                cell=QTableWidgetItem(val)
                cell.setTextAlignment(CENTER)
                cell.setFont(font(12 if j>=5 else 13,j==2,j<5))
                if t.widths[j]: t.widths[j]=max(t.widths[j],QFontMetrics(cell.font()).horizontalAdvance(val)+12)
                cell.setForeground(QColor(BLUE if j==9 else TEAL if j==6 else PURPLE if j==3 else MUTED if j in (0,1,7) else INK))
                cell.setToolTip(val+'   ·   轮次 '+r['turn'][:8])
                t.setItem(i,j,cell)
        t.fit()
        if rows: t.selectRow(sel)
        t.horizontalScrollBar().setValue(offset)
        t.setUpdatesEnabled(True)
        t.blockSignals(False)
        self.detail()

    def show_periods(self,show):
        self.periods.setVisible(show)
        self.chart.setVisible(not show)
        self.periods_button.setText('返回逐轮图表' if show else '查看 5 小时分期')
        self.trend_title.setText(f'第 {len(self.rows)-self.table.currentRow()} 轮  ·  5 小时分期' if show else '逐轮消耗   /   token')

    def detail(self):
        self.chart.update()
        i=self.table.currentRow()
        net=self.app.data.get('network') or {}
        five=(net or self.app.data).get('fiveHour') or {}
        r=self.rows[i] if 0<=i<len(self.rows) else {}
        periods=[] if self.table.isColumnHidden(8) else (r.get('shortAllocation') or {}).get('periods',[])
        self.periods_button.setVisible(bool(periods))
        if not periods: self.periods_button.setChecked(False)
        self.periods.setRowCount(len(periods))
        unassigned={p['reset']:p['unassigned'] for p in five.get('totals',[])}
        for index,period in enumerate(periods):
            amount=unassigned.get(period['reset'])
            values=[when(period['reset']*1000),estimate(period),points(amount)+' 个百分点' if amount is not None else '—']
            for j,value in enumerate(values):
                item=QTableWidgetItem(value)
                item.setTextAlignment(CENTER)
                if j==1: item.setForeground(QColor(BLUE))
                self.periods.setItem(index,j,item)
        if self.periods_button.isChecked(): self.show_periods(True)
        if not 0<=i<len(self.rows):
            self.note.setText('暂无任务记录')
            return
        movement='账户周额度变化未知'
        if r.get('delta') is not None:
            movement=f'账户周额度减少 {r["delta"]:g} 个百分点'
        elif r.get('startReset') and r.get('endReset') and r['startReset']!=r['endReset']:
            movement='跨重置周期，未计算差额'
        elif (not self.table.isColumnHidden(8) and r['state'] in ('done','interrupted','synced')
              and not (r.get('allocation') or r.get('waiting') or r.get('upgradeRequired'))):
            movement='周额度'+missing_samples(r.get('opening'),r.get('closing'),r.get('startReset'),r.get('endReset'))
        segments=r.get('segmentCount') or len(r.get('allocation',{}).get('segments',[]))
        if segments>1: movement+=f'  ·  {segments} 段运行'
        previous=''.join(f'  ·  原 {fmt(s["shareTokens"])} token 占 {s["share"]}' for s in r.get('previous',[]))
        weekly=(net or self.app.data).get('weekly') or {}
        note='账户变化包含其他设备。周额度按已记录任务的分段 token 估算，补传后会重算。'
        if net.get('upgradeRequired'):
            note='请将同步服务升级到 2.0.0，以使用新版周额度分摊。'
        if r.get('waiting'): note='有重叠任务仍在运行或等待同步，暂不分摊。'
        if r.get('missing'): note='缺少本段的最终用量，等待补采。'
        if r.get('baseIgnored'): note='同步服务已保留可信度更高的用量，本机估算未采纳。'
        if r.get('allocation'):
            if r['allocation'].get('average'):
                note='请求进度不完整，已按运行段内均速估算。'
            period=next((p for p in weekly.get('totals',[]) if p['reset']==r['allocation']['reset']),None)
            if period: note+=f" 同周期样本未归属 {points(period['unassigned'])} 个百分点。"
        summary='轮次 '+r['turn'][:8]+'   ·   上下文 '+fmt(r.get('used'))+' / '+fmt(r.get('capacity'))
        if self.table.isColumnHidden(5): note='账户变化包含其他设备，估算会在补传后重算。'
        else: summary+='   ·   '+movement
        if not self.table.isColumnHidden(8): note+='\n5 小时  ·  '+short_estimate(r,self.app.data,detail=True)
        self.note.setText(summary+previous+'\n'+note)

class Desktop:
    retry_delays=(1000,2000,4000,8000,16000)

    def __init__(self):
        self.sessions={}
        self.data={}
        self.worker=QProcess()
        self.worker.readyReadStandardOutput.connect(self.receive)
        self.worker.errorOccurred.connect(lambda error:self.offline(error.name.upper()))
        self.worker.finished.connect(lambda code:self.offline('EXIT/'+str(code)))
        self.failed=False
        self.failures=0
        self.retry=QTimer()
        self.retry.setSingleShot(True)
        self.retry.timeout.connect(self.restart)
        self.floating=Floating(self)
        self.history=History(self)
        self.buffer=bytearray()
        self.expiry=QTimer()
        self.expiry.setSingleShot(True)
        self.expiry.setTimerType(Qt.PreciseTimer)
        self.expiry.timeout.connect(self.redraw)

    def show_float(self):
        self.floating.redraw()
        self.floating.show()
        self.floating.raise_()

    def refresh(self):
        self.retry.stop()
        if self.worker.state()==QProcess.NotRunning:
            self.buffer.clear()
            self.failed=False
            self.worker.start('node',['--no-warnings',str(Path(__file__).with_name('dashboard.cjs'))])
        else: self.worker.write(b'refresh\n')

    def visible(self):
        return self.floating.isVisible() or self.history.isVisible()

    def restart(self):
        if self.visible() and self.worker.state()==QProcess.NotRunning: self.refresh()

    def receive(self):
        self.buffer.extend(self.worker.readAllStandardOutput().data())
        if self.failed:
            self.buffer.clear()
            return
        while b'\n' in self.buffer:
            line,_,self.buffer=self.buffer.partition(b'\n')
            data=json.loads(line)
            self.render(data)
            if not data.get('error'): self.failures=0

    def offline(self,reason):
        # A crashed QProcess can report both errorOccurred and finished.
        if self.failed: return
        self.failed=True
        self.buffer.clear()
        if self.worker.state()!=QProcess.NotRunning: self.worker.kill()
        self.render({'error':'连接中断，点击刷新','rows':[]})
        try:
            folder=Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')/'ikunuse'
            folder.mkdir(mode=0o700,parents=True,exist_ok=True)
            with (folder/'errors.log').open('a',encoding='utf-8') as log:
                log.write(datetime.now(timezone.utc).isoformat()+' desktop-worker '+reason+'\n')
        except OSError: pass
        if self.visible() and self.failures<len(self.retry_delays):
            self.retry.start(self.retry_delays[self.failures])
            self.failures+=1

    def render(self,data):
        boundary=data.get('error') or self.data.get('accountGeneration')!=data.get('accountGeneration')
        data=attributed(data)
        sessions=group(data['rows'])
        changed=self.sessions.keys()!=sessions.keys() or self.data.get('sessionNames')!=data.get('sessionNames')
        self.data=data
        self.sessions=sessions
        if boundary:
            self.floating.fixed=None
            self.history.reset_selection()
        if boundary or changed:
            self.floating.session_menu.close()
            self.floating.session_menu.clear()
            QToolTip.hideText()
            if not self.history.isVisible() and (boundary or self.history.sessions): self.history.redraw()
        self.redraw()

    def redraw(self):
        # A quiet worker may not send another frame until well after a reset.
        self.expiry.stop()
        now=datetime.now().timestamp()
        devices=(self.data.get('network') or {}).get('devices',[])
        balances=[current_balance(d,k) for d in (self.data,*devices) for k in ('short','week')]
        resets=[b['reset'] for b in balances if b.get('reset')]
        if resets: self.expiry.start(min(2147483647,int((min(resets)-now)*1000)+1))
        self.floating.redraw()
        if self.history.isVisible(): self.history.redraw()

    def shutdown(self):
        self.retry.stop()
        self.expiry.stop()
        self.failed=True
        self.buffer.clear()
        if self.worker.state()!=QProcess.NotRunning:
            self.worker.blockSignals(True)
            self.worker.closeWriteChannel()
            if not self.worker.waitForFinished(1200):
                self.worker.kill()
                self.worker.waitForFinished(500)
            self.worker.blockSignals(False)
        if self.data or self.history.search.text():
            self.render({'rows':[],'error':'连接已关闭'})
            self.data.clear()

def create_app():
    app=QApplication(sys.argv)
    app.setApplicationName('IKunUse')
    try:
        manifest=Path(__file__).resolve().parents[1]/'plugin.json'
        app.setApplicationVersion(json.loads(manifest.read_text(encoding='utf-8-sig'))['version'])
    except (OSError,ValueError,KeyError,TypeError):
        app.setApplicationVersion('')
    app.setOrganizationName('IKunUse')
    app.setWindowIcon(icon('logo','white'))
    app.setFont(font(13))
    app.setStyle('Fusion')
    app.setStyleSheet('QMenu{background:white;color:#192239;padding:5px;border:1px solid #dfe3ef} QMenu::item{padding:7px 25px} QMenu::item:selected{background:#efefff;color:#4942cc} QToolTip{background:#222e49;color:white;border:0;padding:6px}')
    return app

if __name__=='__main__':
    follow=None
    if sys.platform=='win32':
        try:
            from windows_follow import Follow
        except ModuleNotFoundError:
            if '--watch' in sys.argv: raise
        else:
            follow=Follow()
            follow.request(sys.argv)
            if not follow.primary: sys.exit(0)
    app=create_app()
    desktop=Desktop()
    app.lastWindowClosed.connect(desktop.shutdown)
    app.aboutToQuit.connect(desktop.shutdown)
    if follow:
        app.setQuitOnLastWindowClosed(False)
        timer=QTimer(app)
        timer.timeout.connect(lambda:follow.poll(app,desktop))
        timer.start(1000)
        QTimer.singleShot(0,lambda:follow.poll(app,desktop))
    else:
        desktop.show_float()
        desktop.refresh()
        if '--history' in sys.argv: desktop.history.open(None)
    sys.exit(app.exec())
