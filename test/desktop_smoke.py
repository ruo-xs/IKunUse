"""Run with python -B test/desktop_smoke.py. Only synthetic rows are used."""
import json
import os
from pathlib import Path
import sys
import time
from tempfile import TemporaryDirectory
from unittest.mock import patch
if sys.platform!='win32': os.environ.setdefault('QT_QPA_PLATFORM','offscreen')
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'plugins'/'ikunuse'/'src'))
from desktop import Qt, Desktop, Floating, create_app, session_quota, TEAL, PURPLE, BLUE
from PySide6.QtCore import QEvent, QPoint, QPointF, QProcess, QRect, QSettings, QTimer
from PySide6.QtGui import QEnterEvent, QMouseEvent, QFontDatabase
from PySide6.QtTest import QTest
from PySide6.QtWidgets import QLabel, QPushButton

app=create_app()
if sys.platform=='win32' and app.platformName()=='offscreen':
    # Qt's offscreen backend does not discover Windows fonts.
    for face in ('msyh.ttc','msyhbd.ttc','segoeui.ttf','seguisb.ttf'):
        QFontDatabase.addApplicationFont(str(Path(os.environ['WINDIR'])/'Fonts'/face))
prefs=TemporaryDirectory()
settings=QSettings(str(Path(prefs.name)/'desktop.ini'),QSettings.IniFormat)
patch('desktop.QSettings',return_value=settings).start()
ui=Desktop()
for view in [ui.floating,ui.history]:
    view.setAttribute(Qt.WA_DontShowOnScreen)
now=int(time.time()*1000)
reset=now//1000+86400
short_reset=now//1000+3600
short=dict(left=52,reset=short_reset)
rows=[dict(session=k,turn=str(i),tokens=1000+i,ts=now-i*30000,state='done',share='0.1%',
           opening=70,closing=69,startReset=reset,endReset=reset,used=500,capacity=1000)
      for k in ['11111111','22222222'] for i in range(4)]
data=dict(rows=rows,week=dict(left=69,reset=reset),checked=now)
ui.render(data)
ui.show_float()
version=json.loads((Path(__file__).resolve().parents[1]/'package.json').read_text(encoding='utf-8'))['version']
assert 'v'+version in ui.floating.windowTitle()
badge=next(b for b in ui.floating.face.findChildren(QLabel) if b.toolTip()=='v'+version)
assert badge.isVisible() and badge.text()==badge.fontMetrics().elidedText(badge.toolTip(),Qt.ElideRight,badge.width()-4)
ui.floating.open_history()
app.processEvents()
def check_taskbar():
    if sys.platform!='win32': return
    for window in (ui.floating,ui.history):
        assert window.windowType()==Qt.Tool
        assert window.testAttribute(Qt.WA_QuitOnClose)
        if app.platformName()=='windows':
            import win32con,win32gui
            flags=win32gui.GetWindowLong(int(window.winId()),win32con.GWL_EXSTYLE)
            assert flags & win32con.WS_EX_TOOLWINDOW and not flags & win32con.WS_EX_APPWINDOW

check_taskbar()
for pinned in (False,True):
    ui.floating.toggle_pin()
    assert ui.floating.pinned==pinned and ui.floating.isVisible()
    check_taskbar()
assert ui.history.table.rowCount()==4 and len(ui.sessions)==2
names={'11111111':'账本 & 核对','22222222':'<b>Release</b> 发布复核 '+('超长标题'*30)}
ui.render(dict(data,sessionNames=names))
app.processEvents()
assert ui.history.list.item(0).text()==names['11111111']
assert ui.history.heading.text()==names['11111111'] and '账本 && 核对' in ui.floating.session.text()
assert '11111111' not in ui.floating.session.text()
menu=ui.floating.session_menu
menu.setAttribute(Qt.WA_DontShowOnScreen)
menu_checks=[]
def switch_account():
    try:
        menu_checks.append('账本 && 核对' in menu.actions()[1].text())
        ui.render(dict(data,sessionNames=names,week=dict(left=65,reset=reset)))
        menu_checks.append(menu.isVisible())
        ui.render(dict(rows=[],error='无法核验账户'))
        menu_checks.append(not menu.isVisible())
    finally: menu.close()
QTimer.singleShot(0,switch_account)
ui.floating.select_session()
assert menu_checks==[True,True,True]
assert not ui.floating.session_menu.actions() and ui.history.list.count()==0
assert '账本' not in ui.floating.session.toolTip()+ui.history.heading.toolTip()
ui.render(dict(data,sessionNames=names))
ui.history.search.setText('rEleAsE')
assert ui.history.list.count()==1 and ui.history.current=='22222222'
assert ui.history.heading.textFormat()==Qt.PlainText and '…' in ui.history.heading.text()
assert '&lt;b&gt;' in ui.history.heading.toolTip() and '<b>Release' not in ui.history.heading.toolTip()
ui.floating.choose('22222222')
assert '…' in ui.floating.session.text() and names['22222222'] in ui.floating.session.accessibleName()
assert '固定' in ui.floating.session.text()
ui.history.search.setText('1111')
assert ui.history.current=='11111111'
ui.history.search.clear()
ui.render(dict(data,sessionNames={'22222222':'改名后'}))
assert '改名后' in ui.floating.session.text() and ui.floating.active()=='22222222'
assert '11111111' in ui.history.heading.text()
ui.floating.choose(None)
ui.render(data)
assert '11111111' in ui.floating.session.text() and '改名后' not in ui.floating.session.toolTip()
assert '1 个百分点' in session_quota(ui.history.rows,data)
share=dict(units=250000,tokens=1000,start=now-5000,end=now,reset=reset)
weekly=dict(shares={'111111110':share},totals=[dict(reset=reset,unassigned=0)])
ui.render(dict(data,weekly=weekly))
assert ui.history.table.item(0,6).text()=='≈0.25%'
for interval in [(now-6000,now-5000),(now, None),(now-10000,now-7000)]:
    ui.render(dict(data,weekly=dict(weekly,pending=[interval])))
    assert ui.history.table.item(0,6).text()=='≈0.25%'
for interval in [(now-1000,None),(now-7000,now-4999),(now-4000,now-2000)]:
    ui.render(dict(data,weekly=dict(weekly,pending=[interval])))
    assert ui.history.table.item(0,6).text()=='待结算'
    assert ui.history.table.item(0,3).text()=='0.1%'
for state in ['pending','unfinished']:
    uncertain=dict(rows[1],state=state,started=now-6000,ts=now-1500)
    ui.render(dict(data,rows=[rows[0],uncertain,*rows[2:]],weekly=weekly))
    assert ui.history.table.item(0,6).text()=='待结算'
    assert ui.history.table.item(0,3).text()=='0.1%'
segmented=dict(share,segments=[[now-5000,now-4500],[now-1500,now]],average=True)
ui.render(dict(data,rows=[dict(rows[0],segmentCount=2),*rows[1:]],
               weekly=dict(weekly,shares={'111111110':segmented},pending=[[now-4000,now-2000]])))
assert ui.history.table.item(0,6).text()=='均速≈0.25%' and '均速' in ui.history.note.text()
assert '2 段运行' in ui.history.note.text()
ui.render(dict(data,weekly=dict(weekly,shares={'111111110':segmented},pending=[[now-5000,now-4500]])))
assert ui.history.table.item(0,6).text()=='待结算'
ui.render(data)
assert ui.history.table.item(0,6).text()=='—'
table=ui.history.table
assert table.isColumnHidden(8) and table.isColumnHidden(9)
base_size=ui.floating.size()
turn=dict(share,units=2000000,opening=60,closing=52,startReset=short_reset,endReset=short_reset,
          periods=[dict(reset=short_reset,units=2000000)])
five=dict(shares={'111111110':turn},totals=[dict(reset=short_reset,unassigned=0)])
dual=dict(data,weekly=weekly,short=short,fiveHour=five)
ui.render(dual)
app.processEvents()
assert ui.floating.size()!=base_size
assert all(not table.isColumnHidden(i) for i in range(10))
assert [table.item(0,i).text() for i in (3,5,6,7,8,9)]==['0.1%','70%  →  69%','≈0.25%','已完成','60%  →  52%','≈2%']
assert '缺' in table.item(1,9).text() and '52%' in ui.history.quota.accessibleDescription()
assert '5 小时' in ui.floating.face.accessibleDescription() and '≈2%' in ui.floating.face.accessibleDescription()
assert ui.floating.session.y()>=round(252*ui.floating.scale)
history_size=ui.history.size()
ui.history.resize(810,610)
app.processEvents()
scroll=table.horizontalScrollBar()
assert scroll.maximum()>0
scroll.setValue(scroll.maximum())
ui.render(dict(dual,rows=[dict(rows[0],used=450),*rows[1:]]))
app.processEvents()
assert scroll.value()==scroll.maximum()
ui.history.resize(history_size)
ui.render(dict(dual,week=None))
assert ui.floating.size()==base_size
assert '周' not in ui.floating.tab.accessibleDescription()
assert '5 小时' in ui.history.quota.accessibleDescription() and '周' not in ui.history.quota.accessibleDescription()
ui.render(dict(dual,short=dict(left=0,reset=None)))
assert '0%' in ui.history.quota.accessibleDescription() and '重置时间未知' in ui.history.quota.accessibleDescription()
ui.render(dict(dual,short=dict(left=20,reset=now//1000-1)))
assert ui.floating.size()==base_size and '5 小时' not in ui.history.quota.accessibleDescription()
assert not table.isColumnHidden(9) and table.item(0,9).text()=='≈2%'
for invalid in [None,'52%',dict(short,reset='expired'),*(dict(short,left=x) for x in (None,False,-1,101))]:
    ui.render(dict(data,short=invalid))
    assert ui.floating.size()==base_size and table.isColumnHidden(9)
    assert table.item(0,9) is None
ui.render(dict(dual,short=dict(left=52,reset=time.time()+.1)))
assert ui.floating.size()!=base_size
QTest.qWait(180)
assert ui.floating.size()==base_size and '5 小时' not in ui.floating.tab.accessibleDescription()
assert not table.isColumnHidden(9) and table.item(0,9).text()=='≈2%'
ui.render(dict(data,rows=[dict(rows[0],shortOpening=0,shortStartReset=short_reset),*rows[1:]]))
assert table.item(0,8).text()=='0%  →  —' and '缺' in table.item(0,9).text()
assert '终点' in ui.history.note.text()
ui.render(dict(dual,fiveHour=dict(five,pending=[[now-2000,None]])))
assert table.item(0,9).text()=='待结算' and table.item(0,6).text()=='≈0.25%'
ui.render(dict(dual,weekly=dict(weekly,pending=[[now-2000,None]])))
assert table.item(0,9).text()=='≈2%' and table.item(0,6).text()=='待结算'
for state in ('active','unfinished','pending'):
    waiting=dict(dual,rows=[rows[0],dict(rows[1],state=state,started=now-6000,ts=now-3000)])
    ui.render(waiting)
    assert table.item(0,9).text()=='待结算'
    ui.render(dict(waiting,fiveHour=dict(five,pending=[])))
    assert table.item(0,9).text()=='≈2%' and table.item(0,6).text()=='待结算'
    ui.render(dict(waiting,fiveHour=dict(five,pending=[[now-2000,None]])))
    assert table.item(0,9).text()=='待结算'
paused=dict(turn,segments=[[now-5000,now-4500],[now-1500,now]])
ui.render(dict(dual,fiveHour=dict(five,shares={'111111110':paused},pending=[[now-4000,now-2000]])))
assert table.item(0,9).text()=='≈2%'
for flags,expected in [({},'未见下降'),({'partial':True},'未归属')]:
    zero=dict(turn,units=0,opening=0,closing=0,periods=[dict(reset=short_reset,units=0)],**flags)
    ui.render(dict(dual,fiveHour=dict(five,shares={'111111110':zero})))
    assert table.item(0,8).text()=='0%  →  0%' and table.item(0,9).text()==expected
ui.render(dict(dual,fiveHour=dict(five,shares={'111111110':dict(turn,units=0,periods=[],unavailable=True)})))
assert '缺' in table.item(0,9).text() and '未见下降' not in table.item(0,9).text()
only=dict(session='11111111',turn='0',state='done',ts=now,started=now-5000,tokens=1000)
ui.render(dict(rows=[only],short=short,fiveHour=five))
assert table.isColumnHidden(5) and table.isColumnHidden(6) and table.item(0,9).text()=='≈2%'
assert '周' not in ui.history.note.text() and '升级' not in ui.history.note.text()
ui.render(dict(rows=[only],short=short,fiveHour=dict(shares={},totals=[],pending=[[now-1000,None]])))
assert table.item(0,9).text()=='待结算'
for state in ('active','unfinished','pending'):
    ui.render(dict(rows=[dict(only,state=state)],short=short))
    assert table.item(0,9).text()=='待结算' and not ui.history.periods_button.isVisible()
previous=short_reset-18000
split=dict(turn,start=(previous-300)*1000,startReset=previous,closing=96,units=5000000,partial=True,
           periods=[dict(reset=previous,units=2000000),dict(reset=short_reset,units=3000000,average=True)])
missing=dict(split,periods=[],units=0,unavailable=True)
ui.render(dict(dual,fiveHour=dict(five,shares={'111111110':missing})))
assert '跨期' in ui.history.note.text() and '缺' in table.item(0,9).text()
assert not ui.history.periods_button.isVisible()
ui.render(dict(dual,fiveHour=dict(five,shares={'111111110':split})))
assert '部分' in table.item(0,9).text() and '5 个百分点' in table.item(0,9).text()
assert table.item(0,8).text()=='60%  跨期  96%'
assert '跨期' in ui.history.note.text() and ui.history.periods_button.isVisible()
ui.history.periods_button.click()
assert ui.history.periods.isVisible() and not ui.history.chart.isVisible()
assert ui.history.periods.rowCount()==2
assert [ui.history.periods.item(i,1).text() for i in range(2)]==['≈2%','均速≈3%']
assert [ui.history.periods.item(i,2).text() for i in range(2)]==['—','0 个百分点']
# Changing plans while viewing a split turn must also close its open breakdown.
by_plan=dict(dual,rows=[dict(rows[0],shortOpening=60,shortClosing=96,shortStartReset=previous,shortEndReset=short_reset),*rows[1:]],
             fiveHour=dict(five,shares={'111111110':split}))
ui.render(dict(by_plan,quotaLayout='week'))
assert [item[0] for item in ui.floating.meters]==['week'] and ui.floating.size()==base_size
assert table.isColumnHidden(8) and table.isColumnHidden(9) and table.item(0,9) is None
assert table.item(0,6).text()=='≈0.25%' and table.item(0,3).text()=='0.1%'
assert ui.history.chart.isVisible() and not ui.history.periods_button.isVisible() and not ui.history.periods.rowCount()
for widget in (ui.floating.tab,ui.floating.face,ui.history.quota):
    assert '5 小时' not in widget.accessibleDescription()
assert '5 小时' not in ui.history.note.text()+ui.history.trend_title.text()
ui.render(dict(by_plan,quotaLayout='dual',short=None))
assert [item[0] for item in ui.floating.meters]==['short','week']
assert '5 小时剩余 —' in ui.floating.tab.accessibleDescription()
assert table.item(0,8).text()=='60%  跨期  96%' and ui.history.periods_button.isVisible()
ui.render(dict(data,quotaLayout='dual',week=None,short=dict(left=99,reset=now//1000-1)))
assert all(not table.isColumnHidden(i) for i in (5,6,8,9))
assert '5 小时剩余 —' in ui.history.quota.accessibleDescription() and '周额度剩余 —' in ui.history.quota.accessibleDescription()
assert table.item(0,8).text()=='—' and table.item(0,9).text()=='缺少样本'
ui.render(dict(by_plan,quotaLayout='dual'))
assert '52%' in ui.floating.tab.accessibleDescription()
table.selectRow(1)
assert ui.history.chart.isVisible() and not ui.history.periods_button.isVisible()
table.selectRow(0)
ui.render(data)
assert table.isColumnHidden(8) and ui.floating.size()==base_size
assert not ui.floating.grab().isNull() and not ui.history.grab().isNull()
QTest.mouseClick(ui.history.chart,Qt.LeftButton,pos=QPoint(110,60))
assert ui.history.table.currentRow()==3
ui.history.search.setText('2222')
assert ui.history.list.count()==1 and ui.history.current=='22222222'
ui.floating.choose('22222222')
ui.render(dict(data,rows=[dict(rows[0],tokens=3000),*rows[1:]]))
assert ui.floating.active()=='22222222'
ui.history.search.clear()
ui.history.list.setCurrentRow(0)
assert ui.history.table.item(0,2).text()=='3,000'
assert ui.history.device_status.isVisible() and '本机' in ui.history.device_status.text()
local=dict(id='12345678',name='工作电脑',online=True,local=True,active=0,rows=[])
ui.render(dict(data,network=dict(status='online',online=1,active=0,devices=[local])))
assert ui.history.device_status.isVisible() and '在线设备  1 台' in ui.history.device_status.text()
assert ui.history.source.isVisible() and '工作电脑' in ui.history.source.currentText()
assert ui.history.source.count()==1 and ui.history.remote is None and ui.history.table.rowCount()==4
remote=dict(id='abcd1234',name='第二台设备',online=True,local=False,active=1,left=62,tokens=8100,
            rows=[dict(rows[0],session='33333333',state='active',tokens=599)])
ui.render(dict(data,network=dict(status='online',online=2,active=1,devices=[local,remote])))
app.processEvents()
assert '在线设备  2 台' in ui.history.device_status.text() and ui.history.source.isEnabled()
assert ui.floating.height()>base_size.height() and ui.history.source.count()==2
assert not ui.floating.grab().isNull()

# Send events through the panel without moving the user's physical mouse.
floating=ui.floating
tiny=QRect(0,0,400,400)
assert Floating.dock_edge(QRect(19,5,362,390),tiny) is None
assert Floating.dock_edge(QRect(19,10,362,390),tiny)=='bottom'
secondary=QRect(-1920,-300,1920,1040)
assert Floating.dock_edge(QRect(-378,0,362,365),secondary)=='right'
assert Floating.dock_edge(QRect(-379,0,362,365),secondary) is None
area=app.primaryScreen().availableGeometry()
middle=area.center()-floating.rect().center()
floating.move(middle)
def drag_to(target):
    start=floating.face.mapToGlobal(QPoint(65,30))
    stop=start+target-floating.pos()
    for kind,pos,key,buttons in [
        (QEvent.MouseButtonPress,start,Qt.LeftButton,Qt.LeftButton),
        (QEvent.MouseMove,stop,Qt.NoButton,Qt.LeftButton),
        (QEvent.MouseButtonRelease,stop,Qt.LeftButton,Qt.NoButton)]:
        local=floating.face.mapFromGlobal(pos)
        app.sendEvent(floating.face,QMouseEvent(kind,QPointF(local),QPointF(pos),key,buttons,Qt.NoModifier))

def hover():
    point=QPointF(floating.rect().center())
    app.sendEvent(floating,QEnterEvent(point,point,QPointF(floating.geometry().center())))
    assert floating.face.isVisible() and floating.fold_timer.isActive()
    assert area.contains(floating.geometry())

def check_rings():
    # Sample each quadrant in the rendered widget, accounting for high-DPI screens.
    def colors(image,radius):
        mid=image.width()/2
        d=radius*image.devicePixelRatio()/2**0.5
        return [image.pixelColor(int(mid+x*d),int(mid+y*d)).name()
                for x,y in [(1,-1),(1,1),(-1,1),(-1,-1)]]
    def snapshot(left,used,expires=reset):
        # The pinned session is second in the list and differs from the newest one.
        ui.render(dict(data,week=dict(left=left,reset=expires),
                       rows=[rows[0],dict(rows[4],used=used,capacity=100)]))
        return floating.tab.grab().toImage()
    track='#e3e8f1'
    rings=snapshot(75,25)
    assert colors(rings,24)==[TEAL,TEAL,TEAL,track]
    assert colors(rings,18.5)==[PURPLE,track,track,track]
    assert floating.tab.accessibleDescription()=='周额度剩余 75%，上下文占用 25%'
    rings=snapshot(0,120)
    assert colors(rings,24)==[track]*4 and colors(rings,18.5)==[PURPLE]*4
    rings=snapshot(100,0)
    assert colors(rings,24)==[TEAL]*4 and colors(rings,18.5)==[track]*4
    expired=snapshot(75,None,now//1000-1)
    assert expired==snapshot(None,None) and expired!=snapshot(0,0)
    dual_rings=dict(dual,short=dict(short,left=50),week=dict(data['week'],left=75),
                    rows=[rows[0],dict(rows[4],used=25,capacity=100)])
    ui.render(dual_rings)
    rings=floating.tab.grab().toImage()
    assert colors(rings,24)==[TEAL,TEAL,TEAL,track]
    assert colors(rings,18.5)==[BLUE,BLUE,track,track]
    assert colors(rings,13)==[PURPLE,track,track,track]
    assert floating.tab.accessibleDescription()=='周额度剩余 75%，5 小时剩余 50%，上下文占用 25%'
    ui.render(dict(dual_rings,week=None))
    rings=floating.tab.grab().toImage()
    assert colors(rings,24)==[BLUE,BLUE,track,track]
    assert colors(rings,18.5)==[PURPLE,track,track,track]
    ui.render(dict(dual_rings,short=dict(short,left=0)))
    assert colors(floating.tab.grab().toImage(),18.5)==[track]*4
    ui.render(dict(dual_rings,short=dict(short,reset=now//1000-1)))
    assert floating.tab.grab().toImage()==snapshot(75,25)

for edge,target in [
        ('left',QPoint(area.left()+(12 if area.width()-floating.width()>32 else 0),middle.y())),
        ('right',QPoint(area.right()-floating.width()+1,middle.y())),
        ('top',QPoint(middle.x(),area.top()-5)),
        ('bottom',QPoint(middle.x(),area.bottom()-floating.height()+1))]:
    drag_to(target)
    assert floating.edge==edge and floating.tab.isVisible(), (edge,floating.geometry())
    check_taskbar()
    assert floating.size()==floating.tab.size() and not floating.face.isVisible()
    docked=floating.geometry()
    assert area.contains(docked)
    if edge=='left': check_rings()
    ui.render(data)
    assert floating.geometry()==docked
    hover()
    peers=[dict(remote,id='abcd123'+str(i)) for i in range(3)]
    ui.render(dict(dual,network=dict(status='online',online=4,active=3,devices=[local,*peers])))
    assert area.contains(floating.geometry())
    controls=floating.face.findChildren(QPushButton)
    assert all(floating.face.rect().contains(b.geometry()) for b in controls)
    assert not any(a.geometry().intersects(b.geometry()) for i,a in enumerate(controls) for b in controls[i+1:])
    ui.render(dict(data,network=dict(status='online',online=2,active=1,devices=[local,remote])))
    assert area.contains(floating.geometry()) and floating.height()>base_size.height()
    with patch('desktop.QCursor') as cursor:
        cursor.pos.return_value=floating.geometry().center()
        floating.fold_if_outside()
        assert floating.face.isVisible()
        cursor.pos.return_value=area.topLeft()-QPoint(10,10)
        with patch('desktop.QApplication.activePopupWidget',return_value=floating.session):
            floating.fold_if_outside()
            assert floating.face.isVisible()
        QTest.qWait(330)
        assert floating.tab.isVisible() and floating.geometry()==docked
    restored=Floating(ui)
    assert restored.edge==edge and restored.geometry()==docked
    restored.deleteLater()
    hover()
    drag_to(middle)
    assert floating.edge is None and floating.face.isVisible() and not floating.fold_timer.isActive()
    assert settings.value('position')==middle and not settings.contains('dockEdge')

ui.history.source.setCurrentIndex(1)
assert ui.history.current=='33333333' and ui.history.table.item(0,2).text()=='599'
assert ui.floating.active()=='22222222' and '62%' in ui.history.period.text()
synced=dict(remote,active=0,rows=[dict(remote['rows'][0],state='synced')])
remote_share=dict(share,device=remote['id'],tokens=599)
ledger=dict(weekly,local=local['id'],shares={'333333330':remote_share})
stale=dict(share,device=local['id'],end=now-1000)
revised=dict(ledger,shares={'333333330':remote_share,'111111110':stale})
ui.render(dict(data,rows=[dict(rows[0],updated=now,started=now-4000),*rows[1:]],
               network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=revised)))
assert ui.history.table.item(0,6).text()=='待结算'
assert ui.sessions['11111111'][0]['waiting']
for revision,expected in [(5,'≈0.25%'),(6,'待结算')]:
    settled=dict(revised,shares={'333333330':remote_share,'111111110':dict(stale,revision=5)})
    ui.render(dict(data,rows=[dict(rows[0],updated=now,started=now-4000,revision=revision),*rows[1:]],
                   network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=settled)))
    assert ui.history.table.item(0,6).text()==expected
aborted=dict(rows[0],state='interrupted',tokens=None,updated=now,started=now-4000,revision=6)
ui.render(dict(data,rows=[aborted,*rows[1:]],
               network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=settled)))
assert ui.history.table.item(0,6).text()=='≈0.25%'
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=ledger)))
assert ui.history.table.item(0,6).text()=='≈0.25%'
remote_turn=dict(turn,device=remote['id'],tokens=599)
remote_five=dict(five,local=local['id'],shares={'333333330':remote_turn})
network=dict(status='online',online=2,active=0,devices=[local,dict(synced,short=short)],weekly=ledger)
# A runs [0,10] and [20,30]. B is entirely in the pause, C overlaps a run.
first=now-30000
a=dict(only,started=first,revision=6,segments=[[first,first+10000],[first+20000,now]])
b=dict(only,session='33333333',tokens=599,state='synced',started=first+12000,ts=first+18000,revision=5)
c=dict(b,turn='1',started=first+22000,ts=first+26000)
peer=dict(synced,rows=[c,b])
shares={r['session']+r['turn']:dict(remote_turn,start=r['started'],end=r['ts'],revision=5) for r in (b,c)}
# A rejected local estimate cannot hold the peer's authoritative share hostage.
from desktop import attributed, weekly_estimate, short_estimate, task_status
def check_terminal(**flags):
    rejected=dict(a,**flags)
    invalid=dict(turn,device=local['id'],revision=5)
    merged=dict(remote_five,shares={**shares,'111111110':invalid})
    return attributed(dict(dual,rows=[rejected],network=dict(network,devices=[local,peer],weekly=merged,fiveHour=merged)))
accepted=check_terminal(baseIgnored=True,shortPending=True)
ignored=accepted['rows'][0]
assert task_status(ignored)==weekly_estimate(ignored)==short_estimate(ignored,accepted)=='本机估算未采纳'
assert 'allocation' not in ignored and 'shortAllocation' not in ignored
assert all('allocation' in x and 'shortAllocation' in x for x in accepted['network']['devices'][1]['rows'])
missing=check_terminal(missing=True,tokens=None,segmentStarted=first+20000)
assert task_status(missing['rows'][0])==weekly_estimate(missing['rows'][0])=='待结算'
overlap,pause=missing['network']['devices'][1]['rows']
assert overlap['waiting'] and overlap['shortWaiting']
assert 'allocation' in pause and 'shortAllocation' in pause

for pending in (True,False):
    prior=dict(turn,device=local['id'],revision=6 if pending else 5)
    split_five=dict(remote_five,shares={**shares,'111111110':prior})
    ui.render(dict(dual,rows=[dict(a,shortPending=pending)],
                   network=dict(network,devices=[local,peer],fiveHour=split_five)))
    assert table.item(1,9).text()=='≈2%' and table.item(0,9).text()=='待结算'
    assert ui.floating.current_row().get('shortWaiting')
    ui.render(dict(dual,rows=[dict(a,segments=None,shortPending=pending)],
                   network=dict(network,devices=[local,peer],fiveHour=split_five)))
    assert table.item(1,9).text()=='待结算'
snapshots=dict(ledger,shares={'333333330':dict(remote_share,start=b['started'],end=b['ts'],revision=5,opening=80,closing=0),
                              '111111110':dict(share,device=local['id'],opening=90,closing=88)})
ui.render(dict(data,network=dict(network,devices=[local,peer],weekly=snapshots)))
assert table.item(1,5).text()=='80%  →  0%' and table.item(1,6).text()=='≈0.25%'
assert ui.history.rows[1]['startReset']==ui.history.rows[1]['endReset']==reset
table.selectRow(1)
assert '账户周额度减少 80 个百分点' in ui.history.note.text()
other=dict(peer,rows=[dict(b,closing=98,endReset=reset+604800)])
ui.render(dict(data,network=dict(network,devices=[local,other],weekly=snapshots)))
assert '跨重置周期' in ui.history.note.text() and '账户周额度减少' not in ui.history.note.text()
assert ui.sessions['11111111'][0]['opening']==70 and ui.sessions['11111111'][0]['closing']==69
ui.render(dict(data,network=dict(network,devices=[local,peer],weekly=dict(snapshots,pending=[[b['ts']-1000,None]]))))
assert table.item(1,6).text()=='待结算'
ui.render(dict(data,network=dict(network,devices=[local,dict(peer,rows=[dict(b,revision=6)])],weekly=snapshots)))
assert table.item(0,5).text()=='—'
for revision,expected in [(5,'≈2%'),(6,'待结算')]:
    revisions=dict(remote_five,shares={'333333330':remote_turn,'111111110':dict(turn,revision=5,device=local['id'])})
    ui.render(dict(dual,rows=[dict(only,revision=revision)],network=dict(network,fiveHour=revisions)))
    assert table.item(0,9).text()==expected and table.item(0,6).text()=='≈0.25%'
    assert ui.floating.current_row().get('shortOpening')==(60 if revision==5 else None)
running=dict(remote,rows=[dict(remote['rows'][0],started=now-1000)])
ui.render(dict(dual,rows=[dict(only,revision=5)],network=dict(network,devices=[local,running],fiveHour=revisions)))
assert table.item(0,9).text()=='待结算' and ui.floating.current_row().get('shortWaiting')
ui.render(dict(dual,network=dict(network,fiveHour=remote_five)))
assert table.item(0,8).text()=='60%  →  52%' and table.item(0,9).text()=='≈2%'
assert '52%' in ui.history.period.text() and '62%' in ui.history.period.text()
ui.render(dict(dual,quotaLayout='week',network=dict(network,fiveHour=remote_five)))
assert table.isColumnHidden(9) and '5 小时' not in ui.history.period.text()+ui.history.note.text()
assert '62%' in ui.history.period.text() and not ui.history.periods_button.isVisible()
ui.render(dict(dual,quotaLayout='week',network=dict(network,shortUpgradeRequired=True)))
assert '5 小时' not in ui.history.device_status.text() and table.isColumnHidden(8)
ui.render(dict(data,quotaLayout='dual',network=dict(network,shortUpgradeRequired=True)))
assert '5 小时' in ui.history.device_status.text() and '升级' in table.item(0,9).text()
assert '52%' in ui.history.period.text()
ui.render(dict(data,network=dict(network,fiveHour=remote_five)))
assert table.item(0,8).text()=='60%  →  52%' and '5 小时' not in ui.history.quota.accessibleDescription()
ui.render(dict(dual,network=dict(network,fiveHour=dict(remote_five,shares={},truncated=True))))
assert '省略' in table.item(0,9).text() and table.item(0,6).text()=='≈0.25%'
ui.render(dict(dual,network=dict(network,fiveHour=dict(remote_five,pending=[[now-1000,None]]))))
assert table.item(0,9).text()=='待结算' and table.item(0,6).text()=='≈0.25%'
ui.render(dict(dual,rows=[dict(rows[0],started=now-2000,shortPending=True)],
               network=dict(network,fiveHour=remote_five)))
assert table.item(0,9).text()=='待结算' and table.item(0,6).text()=='≈0.25%'
ui.render(dict(dual,network=dict(network,shortUpgradeRequired=True)))
assert '升级' in table.item(0,9).text() and table.item(0,6).text()=='≈0.25%'
assert '5 小时' in ui.history.device_status.text() and '升级' in ui.history.device_status.text()
ui.render(dict(data,network=dict(network,shortUpgradeRequired=True)))
assert table.isColumnHidden(9) and '升级' not in ui.history.device_status.text()
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=ledger,upgradeRequired=True)))
assert '升级' in ui.history.note.text() and '0.25%' not in ui.history.table.item(0,6).text()
assert '升级' in ui.history.device_status.text()
ui.render(dict(data,network=dict(status='online',online=2,active=0,devices=[local,synced],weekly=dict(ledger,pending=[[now-1,None]]))))
assert ui.history.table.item(0,6).text()=='待结算'
ui.render(dict(data,network=dict(status='online',online=1,active=0,devices=[local,dict(remote,online=False,rows=[])])))
assert '在线设备  1 台' in ui.history.device_status.text() and '离线' in ui.history.source.currentText()
ui.render(dict(data,network=dict(status='offline')))
assert '同步离线' in ui.history.device_status.text() and ui.history.source.count()==1
assert ui.history.remote is None and '33333333' not in ui.history.sessions
ui.render(dict(dual,network=dict(status='offline')))
assert '离线' in table.item(0,9).text() and '升级' not in ui.history.note.text()
ui.render({'rows':[],'error':'offline'})
assert ui.floating.active() is None and ui.history.table.rowCount()==0

# The same session IDs, names and device IDs can recur across workspaces.
identity=dict(data,sessionNames=names,accountGeneration=1,network=network)
ui.render(identity)
ui.floating.choose('22222222')
ui.history.source.setCurrentIndex(1)
ui.history.search.setText('33333333')
ui.render(dict(identity,sessionNames={'22222222':'更名'}))
assert ui.history.search.text()=='33333333' and ui.history.source.currentIndex()==1
assert ui.floating.fixed=='22222222' and '更名' in ui.floating.session.text()
ui.history.hide()
ui.render(dict(identity,accountGeneration=2,sessionNames={'22222222':'更名'}))
ui.history.search.undo()
assert not ui.history.search.text() and ui.history.source.currentIndex()==0
assert ui.floating.fixed is None and ui.history.remote is None
assert '33333333' not in ui.history.heading.toolTip() and ui.history.list.count()==2
ui.history.show()
ui.history.search.setText('更名')
ui.floating.choose('22222222')
ui.render(dict(rows=[],error='待核验',accountGeneration=2))
assert not ui.history.search.text() and ui.floating.fixed is None and ui.history.list.count()==0
assert not ui.history.periods.rowCount() and '更名' not in ui.history.heading.toolTip()
ui.render(dict(identity,accountGeneration=3))
assert ui.history.list.count()==2

# Old peers lack weekReset. Fresh peers expire independently of short and local balances.
ui.history.source.setCurrentIndex(1)
assert '62%' in ui.history.period.text()
peer_balance=dict(synced,short=short,weekReset=time.time()+.15)
ui.render(dict(identity,accountGeneration=3,network=dict(network,devices=[local,peer_balance])))
assert '62%' in ui.history.period.text() and '52%' in ui.history.period.text()
QTest.qWait(250)
assert '62%' not in ui.history.period.text() and '52%' in ui.history.period.text()
assert '69%' in ui.floating.face.accessibleDescription()

# Exercise real QProcess signals with synthetic commands, never the user's Node worker.
def await_worker(check):
    for _ in range(400):
        if check(): return
        QTest.qWait(10)
    assert check()

start=ui.worker.start
def launch(executable,arguments):
    if launch_count.call_count in (1,3):
        start(str(Path(prefs.name)/'missing-node'),[])
    elif launch_count.call_count==2:
        start(sys.executable,['-c','print(\'{"rows":[],"error":"offline"}\'); raise SystemExit(9)'])
    else:
        start(sys.executable,['-c','import sys; print(\'{"rows":[],"checked":77}\',flush=True);sys.stdin.read()'])

with patch.dict(os.environ,{'CODEX_HOME':prefs.name}),patch.object(ui.worker,'start',side_effect=launch) as launch_count:
    ui.retry_delays=(40,80)
    ui.history.search.setText('私有搜索')
    ui.refresh()
    await_worker(lambda:launch_count.call_count==3 and ui.worker.state()==QProcess.NotRunning)
    QTest.qWait(200)
    assert launch_count.call_count==3 and not ui.retry.isActive()
    assert not ui.history.search.text() and not ui.sessions
    logfile=Path(prefs.name)/'ikunuse'/'errors.log'
    failures=logfile.read_text(encoding='utf-8')
    assert failures.count('desktop-worker')==3 and '私有搜索' not in failures and 'missing-node' not in failures
    ui.refresh()
    await_worker(lambda:ui.data.get('checked')==77)
    assert launch_count.call_count==4
    ui.retry_delays=(300,600)
    ui.worker.kill()
    assert ui.worker.waitForFinished(3000)
    assert ui.retry.isActive() and logfile.read_text(encoding='utf-8').count('desktop-worker')==4
    ui.refresh()
    assert not ui.retry.isActive()
    await_worker(lambda:ui.data.get('checked')==77)
    ui.worker.kill()
    assert ui.worker.waitForFinished(3000) and ui.retry.isActive()
    ui.history.hide()
    ui.floating.hide()
    QTest.qWait(350)
    assert launch_count.call_count==5 and not ui.retry.isActive()
    ui.history.show()
    ui.refresh()
    await_worker(lambda:ui.data.get('checked')==77)
    ui.worker.kill()
    assert ui.worker.waitForFinished(3000) and ui.retry.isActive()
    ui.shutdown()
    QTest.qWait(350)
    assert launch_count.call_count==6
    assert not ui.worker.processId() and not ui.expiry.isActive() and not ui.retry.isActive()

if sys.platform=='win32':
    from unittest.mock import Mock
    import windows_follow as w
    # Hidden, owned and tool windows must not keep the dashboard running.
    with patch.object(w,'win32gui') as gui, patch.object(w,'win32process') as proc, \
         patch.object(w.win32api,'OpenProcess',side_effect=[w.win32api.error(),1,2,3]):
        handles=[1,2,3,4,5]
        gui.EnumWindows.side_effect=lambda check,arg:[check(h,arg) for h in handles]
        gui.IsWindowVisible.side_effect=lambda h:h!=1
        gui.GetWindow.side_effect=lambda h,flag:h==2
        gui.GetWindowLong.side_effect=lambda h,flag:w.win32con.WS_EX_TOOLWINDOW if h==3 else 0
        proc.GetModuleFileNameEx.side_effect=['codex.exe','ChatGPT.exe','CHATGPT.EXE']
        assert not w.chatgpt_open()
        handles[:]=[6,7]
        assert w.chatgpt_open()
        handles.remove(6)
        assert w.chatgpt_open()
    app.setQuitOnLastWindowClosed(False)
    def start_test_worker():
        if not ui.worker.processId():
            ui.worker.start(sys.executable,['-c','import sys; sys.stdin.read()'])
            assert ui.worker.waitForStarted(2000)
    ui.refresh=start_test_worker
    ui.history.hide()
    ui.floating.hide()
    with TemporaryDirectory() as folder, patch.object(w,'INSTANCE',w.INSTANCE+str(os.getpid())), \
         patch.object(w,'CHOICE',Path(folder)/'prefs'/'follow-choice'), \
         patch.object(w,'STARTUP',Path(folder)/'test.lnk'), patch.object(w,'chatgpt_open') as host:
        with patch.object(w.subprocess,'Popen') as launch:
            w.configure(True,initial=True)
            assert w.CHOICE.read_text()=='on' and w.ours(w.shortcut())
            w.configure(True,initial=True)
            launch.assert_called_once()
        primary,second=w.Follow(),w.Follow()
        assert primary.primary and not second.primary
        controller=Mock()
        def tick(opened):
            host.return_value=opened
            primary.poll(controller,ui)
        tick(False)
        assert not ui.floating.isVisible() and not ui.worker.processId()
        tick(True)
        assert ui.floating.isVisible() and ui.worker.processId()
        ui.floating.close()
        tick(True)
        assert not ui.floating.isVisible() and not ui.worker.processId()
        second.request(['--history'])
        tick(True)
        assert ui.floating.isVisible() and ui.history.isVisible()
        ui.render(data)
        tick(False)
        assert not ui.floating.isVisible() and not ui.history.isVisible()
        assert not ui.worker.processId() and not ui.sessions and not ui.history.rows
        tick(True)
        assert ui.floating.isVisible() and ui.worker.processId()
        controller.quit.assert_not_called()
        ui.render(data)
        second.request(['--history'])
        tick(False)
        assert ui.history.isVisible() and not ui.sessions and not ui.history.rows
        tick(True)
        link=w.shortcut()
        link.Arguments='--other-install'
        link.Save()
        try: w.configure(False)
        except SystemExit: pass
        else: raise AssertionError('removed an unrelated shortcut')
        assert w.STARTUP.exists()
        primary.stamp=None
        tick(True)
        assert not ui.worker.processId() and not primary.enabled
        link.Arguments=w.subprocess.list2cmdline(w.ARGS)
        link.Save()
        with patch.object(Path,'unlink',side_effect=PermissionError):
            try: w.configure(False)
            except PermissionError: pass
            else: raise AssertionError('failed deletion reported as disabled')
        assert w.STARTUP.exists() and w.CHOICE.read_text()=='on'
        w.configure(False)
        tick(True)
        assert not ui.worker.processId() and not w.STARTUP.exists()
        assert controller.quit.called
        with patch.object(w.subprocess,'Popen') as launch:
            w.configure(True,initial=True)
            assert w.CHOICE.read_text()=='off' and not w.STARTUP.exists()
            launch.assert_not_called()
            w.configure(True)
            assert w.CHOICE.read_text()=='on' and w.STARTUP.exists()
            launch.assert_called_once()
print('Desktop smoke test passed')
