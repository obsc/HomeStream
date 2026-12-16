#!/usr/bin/env node
'use strict';
// Turn a downloaded Chinese subtitle file into a clean Simplified Chinese SRT that is timed to one video file.
//
//   node tools/subs-zh.js --sub <downloaded .srt/.ass/.ssa> --video <episode file> --out <episode base>.zh.srt
//        [--ref <reference subtitles .srt/.vtt/.ass>] [--ffmpeg <path to ffmpeg>] [--json]
//   node tools/subs-zh.js --videos <folder of episodes> --subs <folder of downloaded subtitles> [--ffmpeg ...] [--force]
//        (batch: pairs files by their S01E02 numbers and writes "<episode>.zh.srt" beside each episode)
//
// Steps: read any encoding (UTF-8, UTF-16, GB18030/GBK, Big5); read SRT or ASS; keep the Chinese lines (bilingual files
// lose their English lines, fansub credit lines go too); Traditional characters become Simplified; then the timing is
// matched to the video, against its own subtitle track (--ref, or the first English text track of --video) or, failing
// that, against when people speak in its audio. Prints a JSON report; exit code 2 when the match is poor.
// Traditional-to-Simplified character table: OpenCC (Apache License 2.0), data/dictionary/TSCharacters.txt.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const T2S_PAIRS = '㑯㑔㑳㑇㑶㐹㓨刾㘚㘎㜄㚯㜏㛣㠏㟆㥮㤘㩜㨫㩳㧐㩵擜䁻䀥䃮鿎䊷䌶䋙䌺䋚䌻䋹䌿䋻䌾䍦䍠䎱䎬䙡䙌䜀䜧䝼䞍䥇䦂䥑鿏䥱䥾䦛䦶䦟䦷䯀䯅䰾鲃䱷䲣䱽䲝䲁鳚䲘鳤䴉鹮丟丢並并乾干亂乱亙亘亞亚佇伫佈布佔占併并來来侖仑侶侣侷局俁俣係系俔伣俠侠俥伡俬私倀伥倆俩倈俫倉仓個个們们倖幸倫伦倲㑈偉伟偑㐽側侧偵侦偽伪傌㐷傑杰傖伧傘伞備备傢家傭佣傯偬傳传傴伛債债傷伤傾倾僂偻僅仅僉佥僑侨僕仆僞伪僥侥僨偾僱雇價价儀仪儁俊儂侬億亿儈侩儉俭儎傤儐傧儔俦儕侪儘尽償偿優优儲储儷俪儸㑩儺傩儻傥儼俨兇凶兌兑兒儿兗兖內内兩两冊册冑胄冪幂凈净凍冻凜凛凱凯別别刪删剄刭則则剋克剎刹剗刬剛刚剝剥剮剐剴剀創创剷铲劃划劄札劇剧劉刘劊刽劌刿劍剑劏㓥劑剂劚㔉勁劲動动務务勛勋勝胜勞劳勢势勩勚勱劢勳勋勵励勸劝勻匀匭匦匯汇匱匮區区協协卹恤卻却卽即厙厍厠厕厤历厭厌厲厉厴厣參参叄叁叢丛吒咤吳吴吶呐呂吕咼呙員员唄呗唸念問问啓启啞哑啟启啢唡喎㖞喚唤喪丧喫吃喬乔單单喲哟嗆呛嗇啬嗊唝嗎吗嗚呜嗩唢嗶哔嘆叹嘍喽嘓啯嘔呕嘖啧嘗尝嘜唛嘩哗嘮唠嘯啸嘰叽嘵哓嘸呒嘽啴噁恶噓嘘噚㖊噝咝噠哒噥哝噦哕噯嗳噲哙噴喷噸吨噹当嚀咛嚇吓嚌哜嚐尝嚕噜嚙啮嚥咽嚦呖嚨咙嚮向嚲亸嚳喾嚴严嚶嘤囀啭囁嗫囂嚣囅冁囈呓囉啰囌苏囑嘱囪囱圇囵國国圍围園园圓圆圖图團团垻坝埡垭埰采執执堅坚堊垩堖垴堝埚堯尧報报場场塊块塋茔塏垲塒埘塗涂塚冢塢坞塤埙塵尘塹堑墊垫墜坠墮堕墰坛墳坟墶垯墻墙墾垦壇坛壋垱壎埙壓压壘垒壙圹壚垆壜坛壞坏壟垄壠垅壢坜壩坝壪塆壯壮壺壶壼壸壽寿夠够夢梦夥伙夾夹奐奂奧奥奩奁奪夺奬奖奮奋奼姹妝妆姍姗姦奸娛娱婁娄婦妇婭娅媧娲媯妫媰㛀媼媪媽妈嫋袅嫗妪嫵妩嫺娴嫻娴嫿婳嬀妫嬃媭嬈娆嬋婵嬌娇嬙嫱嬡嫒嬤嬷嬪嫔嬰婴嬸婶孃娘孋㛤孌娈孫孙學学孿孪宮宫寀采寢寝實实寧宁審审寫写寬宽寵宠寶宝將将專专尋寻對对導导尷尴屆届屍尸屓屃屜屉屢屡層层屨屦屬属岡冈峯峰峴岘島岛峽峡崍崃崑昆崗岗崙仑崢峥崬岽嵐岚嵗岁嵾㟥嶁嵝嶄崭嶇岖嶔嵚嶗崂嶠峤嶢峣嶧峄嶨峃嶮崄嶸嵘嶺岭嶼屿嶽岳巋岿巒峦巔巅巖岩巰巯巹卺帥帅師师帳帐帶带幀帧幃帏幓㡎幗帼幘帻幟帜幣币幫帮幬帱幷并幹干幾几庫库廁厕廂厢廄厩廈厦廎庼廕荫廚厨廝厮廟庙廠厂廡庑廢废廣广廩廪廬庐廳厅弒弑弔吊弳弪張张強强彆别彈弹彌弥彎弯彔录彙汇彠彟彥彦彫雕彲彨彿佛後后徑径從从徠徕復复徵征徹彻恆恒恥耻悅悦悞悮悵怅悶闷悽凄惡恶惱恼惲恽惻恻愛爱愜惬愨悫愴怆愷恺愾忾慄栗態态慍愠慘惨慚惭慟恸慣惯慤悫慪怄慫怂慮虑慳悭慶庆慺㥪慼戚慾欲憂忧憊惫憐怜憑凭憒愦憖慭憚惮憤愤憫悯憮怃憲宪憶忆懇恳應应懌怿懍懔懞蒙懟怼懣懑懤㤽懨恹懲惩懶懒懷怀懸悬懺忏懼惧懾慑戀恋戇戆戔戋戧戗戩戬戰战戱戯戲戏戶户扞捍拋抛拚拼挩捝挱挲挾挟捨舍捫扪捱挨捲卷掃扫掄抡掆㧏掗挜掙挣掛挂採采揀拣揚扬換换揮挥揯搄損损搖摇搗捣搧扇搵揾搶抢摑掴摜掼摟搂摯挚摳抠摶抟摺折摻掺撈捞撏挦撐撑撓挠撝㧑撟挢撣掸撥拨撫抚撲扑撳揿撻挞撾挝撿捡擁拥擄掳擇择擊击擋挡擓㧟擔担據据擠挤擡抬擣捣擬拟擯摈擰拧擱搁擲掷擴扩擷撷擺摆擻擞擼撸擽㧰擾扰攄摅攆撵攏拢攔拦攖撄攙搀攛撺攜携攝摄攢攒攣挛攤摊攪搅攬揽敎教敓敚敗败敘叙敵敌數数斂敛斃毙斆敩斕斓斬斩斷断於于旂旗旣既昇升時时晉晋晝昼暈晕暉晖暘旸暢畅暫暂曄晔曆历曇昙曉晓曏向曖暧曠旷曨昽曬晒書书會会朧胧朮术東东枴拐柵栅柺拐査查桿杆梔栀梘枧條条梟枭梲棁棄弃棊棋棖枨棗枣棟栋棡㭎棧栈棲栖棶梾椏桠椲㭏楊杨楓枫楨桢業业極极榘矩榦干榪杩榮荣榲榅榿桤構构槍枪槓杠槤梿槧椠槨椁槮椮槳桨槶椢槼椝樁桩樂乐樅枞樑梁樓楼標标樞枢樢㭤樣样樧榝樫㭴樳桪樸朴樹树樺桦樿椫橈桡橋桥機机橢椭橫横檁檩檉柽檔档檜桧檟槚檢检檣樯檮梼檯台檳槟檸柠檻槛櫃柜櫓橹櫚榈櫛栉櫝椟櫞橼櫟栎櫥橱櫧槠櫨栌櫪枥櫫橥櫬榇櫱蘖櫳栊櫸榉櫻樱欄栏欅榉權权欏椤欒栾欖榄欞棂欽钦歎叹歐欧歟欤歡欢歲岁歷历歸归歿殁殘残殞殒殤殇殨㱮殫殚殭僵殮殓殯殡殰㱩殲歼殺杀殻壳殼壳毀毁毆殴毿毵氂牦氈毡氌氇氣气氫氢氬氩氳氲氾泛汎泛汙污決决沒没沖冲況况泝溯洩泄洶汹浹浃涇泾涗涚涼凉淒凄淚泪淥渌淨净淩凌淪沦淵渊淶涞淺浅渙涣減减渢沨渦涡測测渾浑湊凑湞浈湧涌湯汤溈沩準准溝沟溫温溮浉溳涢溼湿滄沧滅灭滌涤滎荥滙汇滬沪滯滞滲渗滷卤滸浒滻浐滾滚滿满漁渔漊溇漚沤漢汉漣涟漬渍漲涨漵溆漸渐漿浆潁颍潑泼潔洁潙沩潚㴋潛潜潤润潯浔潰溃潷滗潿涠澀涩澆浇澇涝澐沄澗涧澠渑澤泽澦滪澩泶澮浍澱淀澾㳠濁浊濃浓濄㳡濕湿濘泞濚溁濛蒙濜浕濟济濤涛濧㳔濫滥濰潍濱滨濺溅濼泺濾滤瀂澛瀅滢瀆渎瀇㲿瀉泻瀋沈瀏浏瀕濒瀘泸瀝沥瀟潇瀠潆瀦潴瀧泷瀨濑瀰弥瀲潋瀾澜灃沣灄滠灑洒灕漓灘滩灝灏灡㳕灣湾灤滦灧滟灩滟災灾為为烏乌烴烃無无煉炼煒炜煙烟煢茕煥焕煩烦煬炀煱㶽熅煴熒荧熗炝熱热熲颎熾炽燁烨燈灯燉炖燒烧燙烫燜焖營营燦灿燬毁燭烛燴烩燶㶶燻熏燼烬燾焘爍烁爐炉爛烂爭争爲为爺爷爾尔牀床牆墙牘牍牴抵牽牵犖荦犛牦犢犊犧牺狀状狹狭狽狈猙狰猶犹猻狲獁犸獃呆獄狱獅狮獎奖獨独獪狯獫猃獮狝獰狞獱㺍獲获獵猎獷犷獸兽獺獭獻献獼猕玀猡現现琱雕琺珐琿珲瑋玮瑒玚瑣琐瑤瑶瑩莹瑪玛瑲玱璉琏璡琎璣玑璦瑷璫珰璯㻅環环璵玙璸瑸璽玺璿璇瓊琼瓏珑瓔璎瓚瓒甌瓯甕瓮產产産产畝亩畢毕畫画異异畵画當当疇畴疊叠痙痉痠酸痾疴瘂痖瘋疯瘍疡瘓痪瘞瘗瘡疮瘧疟瘮瘆瘲疭瘺瘘瘻瘘療疗癆痨癇痫癉瘅癒愈癘疠癟瘪癡痴癢痒癤疖癥症癧疬癩癞癬癣癭瘿癮瘾癰痈癱瘫癲癫發发皁皂皚皑皰疱皸皲皺皱盃杯盜盗盞盏盡尽監监盤盘盧卢盪荡眞真眥眦眾众睏困睜睁睞睐瞘眍瞜䁖瞞瞒瞶瞆瞼睑矇蒙矓眬矚瞩矯矫硃朱硜硁硤硖硨砗硯砚碕埼碩硕碭砀碸砜確确碼码碽䂵磑硙磚砖磠硵磣碜磧碛磯矶磽硗磾䃅礄硚礎础礙碍礦矿礪砺礫砾礬矾礱砻祕秘祿禄禍祸禎祯禕祎禡祃禦御禪禅禮礼禰祢禱祷禿秃秈籼稅税稈秆稏䅉稜棱稟禀種种稱称穀谷穇䅟穌稣積积穎颖穠秾穡穑穢秽穩稳穫获穭穞窩窝窪洼窮穷窯窑窵窎窶窭窺窥竄窜竅窍竇窦竈灶竊窃竪竖競竞筆笔筍笋筧笕筴䇲箇个箋笺箏筝箚札節节範范築筑篋箧篔筼篠筿篤笃篩筛篳筚簀箦簍篓簑蓑簞箪簡简簣篑簫箫簹筜簽签簾帘籃篮籌筹籔䉤籙箓籛篯籜箨籟籁籠笼籤签籩笾籪簖籬篱籮箩籲吁粵粤糉粽糝糁糞粪糧粮糰团糲粝糴籴糶粜糹纟糾纠紀纪紂纣約约紅红紆纡紇纥紈纨紉纫紋纹納纳紐纽紓纾純纯紕纰紖纼紗纱紘纮紙纸級级紛纷紜纭紝纴紡纺紬䌷紮扎細细紱绂紲绁紳绅紵纻紹绍紺绀紼绋紿绐絀绌終终絃弦組组絅䌹絆绊絎绗結结絕绝絛绦絝绔絞绞絡络絢绚給给絨绒絰绖統统絲丝絳绛絶绝絹绢綁绑綃绡綆绠綈绨綉绣綌绤綏绥綐䌼綑捆經经綜综綞缍綠绿綢绸綣绻綫线綬绶維维綯绹綰绾綱纲網网綳绷綴缀綵彩綸纶綹绺綺绮綻绽綽绰綾绫綿绵緄绲緇缁緊紧緋绯緑绿緒绪緓绬緔绱緗缃緘缄緙缂線线緝缉緞缎締缔緡缗緣缘緦缌編编緩缓緬缅緯纬緱缑緲缈練练緶缏緹缇緻致緼缊縈萦縉缙縊缢縋缒縐绉縑缣縕缊縗缞縛缚縝缜縞缟縟缛縣县縧绦縫缝縭缡縮缩縱纵縲缧縳䌸縴纤縵缦縶絷縷缕縹缥總总績绩繃绷繅缫繆缪繒缯織织繕缮繚缭繞绕繡绣繢缋繩绳繪绘繫系繭茧繮缰繯缳繰缲繳缴繸䍁繹绎繼继繽缤繾缱繿䍀纇颣纈缬纊纩續续纍累纏缠纓缨纔才纖纤纘缵纜缆缽钵罃䓨罈坛罌罂罎坛罰罚罵骂罷罢羅罗羆罴羈羁羋芈羣群羥羟羨羡義义羶膻習习翫玩翬翚翹翘翽翙耬耧耮耢聖圣聞闻聯联聰聪聲声聳耸聵聩聶聂職职聹聍聽听聾聋肅肃脅胁脈脉脛胫脣唇脩修脫脱脹胀腎肾腖胨腡脶腦脑腫肿腳脚腸肠膃腽膕腘膚肤膞䏝膠胶膩腻膽胆膾脍膿脓臉脸臍脐臏膑臘腊臚胪臟脏臠脔臢臜臥卧臨临臺台與与興兴舉举舊旧舖铺舘馆艙舱艤舣艦舰艫舻艱艰艷艳芻刍苧苎茲兹荊荆莊庄莖茎莢荚莧苋華华菴庵菸烟萇苌萊莱萬万萴荝萵莴葉叶葒荭葤荮葦苇葯药葷荤蒐搜蒓莼蒔莳蒕蒀蒞莅蒼苍蓀荪蓆席蓋盖蓮莲蓯苁蓴莼蓽荜蔔卜蔘参蔞蒌蔣蒋蔥葱蔦茑蔭荫蕁荨蕆蒇蕎荞蕒荬蕓芸蕕莸蕘荛蕢蒉蕩荡蕪芜蕭萧蕷蓣薀蕰薈荟薊蓟薌芗薑姜薔蔷薘荙薟莶薦荐薩萨薴苧薵䓓薹苔薺荠藍蓝藎荩藝艺藥药藪薮藭䓖藴蕴藶苈藹蔼藺蔺蘀萚蘄蕲蘆芦蘇苏蘊蕴蘋苹蘚藓蘞蔹蘢茏蘭兰蘺蓠蘿萝虆蔂處处虛虚虜虏號号虧亏虯虬蛺蛱蛻蜕蜆蚬蝕蚀蝟猬蝦虾蝨虱蝸蜗螄蛳螞蚂螢萤螮䗖螻蝼螿螀蟄蛰蟈蝈蟎螨蟣虮蟬蝉蟯蛲蟲虫蟶蛏蟻蚁蠁蚃蠅蝇蠆虿蠍蝎蠐蛴蠑蝾蠔蚝蠟蜡蠣蛎蠨蟏蠱蛊蠶蚕蠻蛮衆众衊蔑術术衕同衚胡衛卫衝冲袞衮袷夹裊袅裏里補补裝装裡里製制複复褌裈褘袆褲裤褳裢褸褛褻亵襇裥襉裥襏袯襖袄襝裣襠裆襤褴襪袜襬摆襯衬襲袭襴襕覈核見见覎觃規规覓觅視视覘觇覡觋覥觍覦觎親亲覬觊覯觏覲觐覷觑覺觉覽览覿觌觀观觴觞觶觯觸触訁讠訂订訃讣計计訊讯訌讧討讨訐讦訒讱訓训訕讪訖讫託托記记訛讹訝讶訟讼訢䜣訣诀訥讷訩讻訪访設设許许訴诉訶诃診诊註注証证詁诂詆诋詎讵詐诈詒诒詔诏評评詖诐詗诇詘诎詛诅詞词詠咏詡诩詢询詣诣試试詩诗詫诧詬诟詭诡詮诠詰诘話话該该詳详詵诜詼诙詿诖誄诔誅诛誆诓誇夸誌志認认誑诳誒诶誕诞誘诱誚诮語语誠诚誡诫誣诬誤误誥诰誦诵誨诲說说説说誰谁課课誶谇誹诽誼谊誾訚調调諂谄諄谆談谈諉诿請请諍诤諏诹諑诼諒谅論论諗谂諛谀諜谍諝谞諞谝諡谥諢诨諤谔諦谛諧谐諫谏諭谕諮咨諱讳諳谙諶谌諷讽諸诸諺谚諼谖諾诺謀谋謁谒謂谓謄誊謅诌謊谎謎谜謐谧謔谑謖谡謗谤謙谦謚谥講讲謝谢謠谣謡谣謨谟謫谪謬谬謭谫謳讴謹谨謾谩譁哗證证譎谲譏讥譖谮識识譙谯譚谭譜谱譟噪譫谵譭毁譯译議议譴谴護护譸诪譽誉譾谫讀读讅谉變变讋詟讌䜩讎雠讒谗讓让讕谰讖谶讚赞讜谠讞谳谿溪豈岂豎竖豐丰豔艳豬猪豶豮貍狸貓猫貙䝙貝贝貞贞貟贠負负財财貢贡貧贫貨货販贩貪贪貫贯責责貯贮貰贳貲赀貳贰貴贵貶贬買买貸贷貺贶費费貼贴貽贻貿贸賀贺賁贲賂赂賃赁賄贿賅赅資资賈贾賊贼賑赈賒赊賓宾賕赇賙赒賚赉賜赐賞赏賠赔賡赓賢贤賣卖賤贱賦赋賧赕質质賫赍賬账賭赌賰䞐賴赖賵赗賺赚賻赙購购賽赛賾赜贄贽贅赘贇赟贈赠贊赞贋赝贍赡贏赢贐赆贓赃贔赑贖赎贗赝贛赣贜赃赬赪趕赶趙赵趨趋趲趱跡迹踐践踰逾踴踊蹌跄蹕跸蹟迹蹠跖蹣蹒蹤踪蹺跷躂跶躉趸躊踌躋跻躍跃躎䟢躑踯躒跞躓踬躕蹰躚跹躡蹑躥蹿躦躜躪躏軀躯車车軋轧軌轨軍军軑轪軒轩軔轫軛轭軟软軤轷軫轸軲轱軸轴軹轵軺轺軻轲軼轶軾轼較较輅辂輇辁輈辀載载輊轾輒辄輓挽輔辅輕轻輛辆輜辎輝辉輞辋輟辍輥辊輦辇輩辈輪轮輬辌輯辑輳辏輸输輻辐輼辒輾辗輿舆轀辒轂毂轄辖轅辕轆辘轉转轍辙轎轿轔辚轟轰轡辔轢轹轤轳辦办辭辞辮辫辯辩農农迴回逕径這这連连週周進进遊游運运過过達达違违遙遥遜逊遞递遠远遡溯適适遲迟遶绕遷迁選选遺遗遼辽邁迈還还邇迩邊边邏逻邐逦郟郏郵邮鄆郓鄉乡鄒邹鄔邬鄖郧鄧邓鄭郑鄰邻鄲郸鄴邺鄶郐鄺邝酇酂酈郦醃腌醖酝醜丑醞酝醟蒏醣糖醫医醬酱醱酦釀酿釁衅釃酾釅酽釋释釐厘釒钅釓钆釔钇釕钌釗钊釘钉釙钋針针釣钓釤钐釦扣釧钏釩钒釵钗釷钍釹钕釺钎釾䥺鈀钯鈁钫鈃钘鈄钭鈅钥鈈钚鈉钠鈍钝鈎钩鈐钤鈑钣鈒钑鈔钞鈕钮鈞钧鈡钟鈣钙鈥钬鈦钛鈧钪鈮铌鈰铈鈳钶鈴铃鈷钴鈸钹鈹铍鈺钰鈽钸鈾铀鈿钿鉀钾鉅巨鉆钻鉈铊鉉铉鉋铇鉍铋鉑铂鉕钷鉗钳鉚铆鉛铅鉞钺鉢钵鉤钩鉦钲鉬钼鉭钽鉳锫鉶铏鉸铰鉺铒鉻铬鉿铪銀银銃铳銅铜銍铚銑铣銓铨銖铢銘铭銚铫銛铦銜衔銠铑銣铷銥铱銦铟銨铵銩铥銪铕銫铯銬铐銱铞銳锐銷销銹锈銻锑銼锉鋁铝鋃锒鋅锌鋇钡鋌铤鋏铗鋒锋鋙铻鋝锊鋟锓鋣铘鋤锄鋥锃鋦锔鋨锇鋩铓鋪铺鋭锐鋮铖鋯锆鋰锂鋱铽鋶锍鋸锯鋼钢錁锞錄录錆锖錇锫錈锩錏铔錐锥錒锕錕锟錘锤錙锱錚铮錛锛錟锬錠锭錡锜錢钱錦锦錨锚錩锠錫锡錮锢錯错録录錳锰錶表錸铼錼镎鍀锝鍁锨鍃锪鍅钫鍆钔鍇锴鍈锳鍊炼鍋锅鍍镀鍔锷鍘铡鍚钖鍛锻鍠锽鍤锸鍥锲鍩锘鍬锹鍰锾鍵键鍶锶鍺锗鍼针鍾钟鎂镁鎄锿鎇镅鎊镑鎌镰鎔镕鎖锁鎘镉鎚锤鎛镈鎡镃鎢钨鎣蓥鎦镏鎧铠鎩铩鎪锼鎬镐鎭镇鎮镇鎰镒鎲镋鎳镍鎵镓鎶鿔鎸镌鎿镎鏃镞鏇旋鏈链鏌镆鏍镙鏐镠鏑镝鏗铿鏘锵鏜镗鏝镘鏞镛鏟铲鏡镜鏢镖鏤镂鏨錾鏰镚鏵铧鏷镤鏹镪鏺䥽鏽锈鐃铙鐋铴鐐镣鐒铹鐓镦鐔镡鐘钟鐙镫鐝镢鐠镨鐥䦅鐦锎鐧锏鐨镄鐫镌鐮镰鐯䦃鐲镯鐳镭鐵铁鐶镮鐸铎鐺铛鐿镱鑄铸鑊镬鑌镔鑑鉴鑒鉴鑔镲鑕锧鑞镴鑠铄鑣镳鑥镥鑭镧鑰钥鑱镵鑲镶鑷镊鑹镩鑼锣鑽钻鑾銮鑿凿钁镢钂镋長长門门閂闩閃闪閆闫閈闬閉闭開开閌闶閎闳閏闰閑闲閒闲間间閔闵閘闸閡阂閣阁閤合閥阀閨闺閩闽閫阃閬阆閭闾閱阅閲阅閶阊閹阉閻阎閼阏閽阍閾阈閿阌闃阒闆板闇暗闈闱闊阔闋阕闌阑闍阇闐阗闒阘闓闿闔阖闕阙闖闯關关闞阚闠阓闡阐闢辟闤阛闥闼陘陉陝陕陞升陣阵陰阴陳陈陸陆陽阳隉陧隊队階阶隕陨際际隨随險险隯陦隱隐隴陇隸隶隻只雋隽雖虽雙双雛雏雜杂雞鸡離离難难雲云電电霑沾霢霡霧雾霽霁靂雳靄霭靆叇靈灵靉叆靚靓靜静靝靔靦腼靨靥鞏巩鞝绱鞦秋鞽鞒韁缰韃鞑韆千韉鞯韋韦韌韧韍韨韓韩韙韪韜韬韝鞲韞韫韻韵響响頁页頂顶頃顷項项順顺頇顸須须頊顼頌颂頎颀頏颃預预頑顽頒颁頓顿頗颇領领頜颌頡颉頤颐頦颏頭头頮颒頰颊頲颋頴颕頷颔頸颈頹颓頻频頽颓顆颗題题額额顎颚顏颜顒颙顓颛顔颜願愿顙颡顛颠類类顢颟顥颢顧顾顫颤顬颥顯显顰颦顱颅顳颞顴颧風风颭飐颮飑颯飒颱台颳刮颶飓颸飔颺飏颻飖颼飕飀飗飄飘飆飙飈飚飛飞飠饣飢饥飣饤飥饦飩饨飪饪飫饫飭饬飯饭飱飧飲饮飴饴飼饲飽饱飾饰飿饳餃饺餄饸餅饼餈糍餉饷養养餌饵餎饹餏饻餑饽餒馁餓饿餕馂餖饾餘余餚肴餛馄餜馃餞饯餡馅館馆餬糊餱糇餳饧餵喂餶馉餷馇餺馎餼饩餾馏餿馊饁馌饃馍饅馒饈馐饉馑饊馓饋馈饌馔饑饥饒饶饗飨饜餍饞馋饢馕馬马馭驭馮冯馱驮馳驰馴驯馹驲駁驳駐驻駑驽駒驹駔驵駕驾駘骀駙驸駛驶駝驼駟驷駡骂駢骈駭骇駰骃駱骆駸骎駿骏騁骋騂骍騅骓騌骔騍骒騎骑騏骐騖骛騙骗騤骙騧䯄騫骞騭骘騮骝騰腾騶驺騷骚騸骟騾骡驀蓦驁骜驂骖驃骠驄骢驅驱驊骅驌骕驍骁驏骣驕骄驗验驚惊驛驿驟骤驢驴驤骧驥骥驦骦驪骊驫骉骯肮髏髅髒脏體体髕髌髖髋髮发鬆松鬍胡鬚须鬢鬓鬥斗鬧闹鬨哄鬩阋鬮阄鬱郁鬹鬶魎魉魘魇魚鱼魛鱽魢鱾魨鲀魯鲁魴鲂魷鱿魺鲄鮁鲅鮃鲆鮊鲌鮋鲉鮍鲏鮎鲇鮐鲐鮑鲍鮒鲋鮓鲊鮚鲒鮜鲘鮝鲞鮞鲕鮣䲟鮦鲖鮪鲔鮫鲛鮭鲑鮮鲜鮳鲓鮶鲪鮺鲝鯀鲧鯁鲠鯇鲩鯉鲤鯊鲨鯒鲬鯔鲻鯕鲯鯖鲭鯗鲞鯛鲷鯝鲴鯡鲱鯢鲵鯤鲲鯧鲳鯨鲸鯪鲮鯫鲰鯰鲶鯴鲺鯷鳀鯽鲫鯿鳊鰁鳈鰂鲗鰃鳂鰆䲠鰈鲽鰉鳇鰌䲡鰍鳅鰏鲾鰐鳄鰒鳆鰓鳃鰛鳁鰜鳒鰟鳑鰠鳋鰣鲥鰥鳏鰧䲢鰨鳎鰩鳐鰭鳍鰮鳁鰱鲢鰲鳌鰳鳓鰵鳘鰷鲦鰹鲣鰺鲹鰻鳗鰼鳛鰾鳔鱂鳉鱅鳙鱈鳕鱉鳖鱒鳟鱔鳝鱖鳜鱗鳞鱘鲟鱝鲼鱟鲎鱠鲙鱣鳣鱤鳡鱧鳢鱨鲿鱭鲚鱯鳠鱷鳄鱸鲈鱺鲡鳥鸟鳧凫鳩鸠鳬凫鳲鸤鳳凤鳴鸣鳶鸢鳾䴓鴆鸩鴇鸨鴉鸦鴒鸰鴕鸵鴛鸳鴝鸲鴞鸮鴟鸱鴣鸪鴦鸯鴨鸭鴯鸸鴰鸹鴴鸻鴷䴕鴻鸿鴿鸽鵁䴔鵂鸺鵃鸼鵐鹀鵑鹃鵒鹆鵓鹁鵜鹈鵝鹅鵠鹄鵡鹉鵪鹌鵬鹏鵮鹐鵯鹎鵰雕鵲鹊鵷鹓鵾鹍鶄䴖鶇鸫鶉鹑鶊鹒鶓鹋鶖鹙鶘鹕鶚鹗鶡鹖鶥鹛鶩鹜鶪䴗鶬鸧鶯莺鶲鹟鶴鹤鶹鹠鶺鹡鶻鹘鶼鹣鶿鹚鷀鹚鷁鹢鷂鹞鷄鸡鷉䴘鷊鹝鷓鹧鷖鹥鷗鸥鷙鸷鷚鹨鷥鸶鷦鹪鷫鹔鷯鹩鷲鹫鷳鹇鷴鹇鷸鹬鷹鹰鷺鹭鷽鸴鸂㶉鸇鹯鸊䴙鸌鹱鸏鹲鸕鸬鸘鹴鸚鹦鸛鹳鸝鹂鸞鸾鹵卤鹹咸鹺鹾鹼碱鹽盐麗丽麥麦麩麸麪面麫面麯曲麴曲麵面麼么麽么黃黄黌黉點点黨党黲黪黴霉黶黡黷黩黽黾黿鼋鼂鼌鼉鼍鼕冬鼴鼹齊齐齋斋齎赍齏齑齒齿齔龀齕龁齗龂齙龅齜龇齟龃齠龆齡龄齣出齦龈齧啮齪龊齬龉齲龋齶腭齷龌龍龙龎厐龐庞龑䶮龔龚龕龛龜龟鿁䜤鿓鿒';
const T2S = new Map();
{ const cp = Array.from(T2S_PAIRS); for (let i = 0; i + 1 < cp.length; i += 2) T2S.set(cp[i], cp[i + 1]); }

const CJK = /[㐀-鿿豈-﫿]/;
const HANS = /[这们说为个么来时会对没过还经发头问样认语话请现实应该让觉当开体员关机从热爱谢东车门间]/g;
const HANT = /[這們說為個麼來時會對沒過還經發頭問樣認語話請現實應該讓覺當開體員關機從熱愛謝東車門間]/g;
const CREDIT = /字幕组|字幕組|人人影视|人人影視|YYeTs|yyets|伊甸园|伊甸園|仅供学习|僅供學習|禁止用于|禁止用於|本字幕由|字幕翻译|字幕翻譯/;

function args(argv) {
  const o = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i]; else o[k] = true;
  }
  return o;
}

// ------------------------------------------------------------------ text and encodings
function decode(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.slice(3).toString('utf8'), encoding: 'utf-8' };
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.slice(2).toString('utf16le'), encoding: 'utf-16le' };
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const b = Buffer.from(buf.slice(2)); b.swap16();
    return { text: b.toString('utf16le'), encoding: 'utf-16be' };
  }
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' }; } catch { /* not UTF-8 */ }
  // GB18030 (mainland, a superset of GBK/GB2312) or Big5 (Taiwan, Hong Kong): keep the one that reads as more Chinese.
  const tries = [];
  for (const enc of ['gb18030', 'big5']) {
    try {
      const text = new TextDecoder(enc).decode(buf);
      const bad = (text.match(/�/g) || []).length;
      const common = (text.match(/[的一是不了在人有我他这這个個们們你说說好吗嗎没沒到要就会會]/g) || []).length;
      tries.push({ text, encoding: enc, score: common - bad * 5 });
    } catch { /* decoder missing */ }
  }
  if (!tries.length) return { text: buf.toString('latin1'), encoding: 'unknown' };
  tries.sort((a, b) => b.score - a.score);
  return { text: tries[0].text, encoding: tries[0].encoding };
}

function toSimplified(text) {
  let out = ''; let n = 0;
  for (const ch of text) { const s = T2S.get(ch); if (s) { out += s; n++; } else out += ch; }
  return { text: out, changed: n };
}

function scriptOf(text) {
  const hans = (text.match(HANS) || []).length; const hant = (text.match(HANT) || []).length;
  return hant > hans ? 'zh-Hant' : 'zh-Hans';
}

// ------------------------------------------------------------------ parsing
function parseTime(t) {
  const m = String(t).trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})(?:[.,:](\d{1,3}))?$/);
  if (!m) return NaN;
  const ms = m[4] ? Number(m[4].padEnd(3, '0')) : 0;
  return (Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + ms;
}

function parseSrtVtt(text) {
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const m = lines[i].match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
    if (!m) continue;
    const start = parseTime(m[1]); const end = parseTime(m[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const body = lines.slice(i + 1).join('\n').replace(/\{\\[^}]*\}/g, '').replace(/<[^>]+>/g, '').trim();
    if (body) cues.push({ start, end, text: body });
  }
  return cues;
}

function parseAss(text) {
  const cues = []; let format = null; let inEvents = false;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    if (/^\[.*\]$/.test(line)) { inEvents = /^\[events\]$/i.test(line); continue; }
    if (!inEvents) continue;
    if (/^format\s*:/i.test(line)) { format = line.replace(/^format\s*:/i, '').split(',').map((s) => s.trim().toLowerCase()); continue; }
    if (!/^dialogue\s*:/i.test(line) || !format) continue;
    const parts = line.replace(/^dialogue\s*:/i, '').split(',');
    const fields = parts.slice(0, format.length - 1).concat(parts.slice(format.length - 1).join(','));
    const get = (k) => fields[format.indexOf(k)];
    const style = String(get('style') || '').trim();
    let body = String(get('text') || '');
    if (/\\p[1-9]/.test(body)) continue; // vector drawings
    body = body.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').trim();
    const start = parseTime(get('start')); const end = parseTime(get('end'));
    if (!body || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    cues.push({ start, end, text: body, style });
  }
  return cues;
}

/** SAMI (.smi), the usual format of Korean subtitle files: each line lasts until the next one of its language. */
function parseSmi(text) {
  const cues = []; const open = new Map();
  for (const m of text.matchAll(/<sync\s+start\s*=\s*["']?(\d+)[^>]*>([\s\S]*?)(?=<sync\s|<\/body|$)/gi)) {
    const at = Number(m[1]); const parts = m[2].split(/<p\b([^>]*)>/i);
    for (let i = 1; i < parts.length; i += 2) {
      const style = ((parts[i].match(/class\s*=\s*["']?(\w+)/i) || [])[1] || '').toUpperCase();
      const line = parts[i + 1].replace(/\s*\n\s*/g, ' ').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;?/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&amp;/gi, '&')
        .split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
      const prev = open.get(style); if (prev) { prev.end = Math.min(prev.start + 8000, at); open.delete(style); }
      if (line) { const c = { start: at, end: at + 4000, text: line, style }; cues.push(c); open.set(style, c); }
    }
  }
  return cues.filter((c) => c.end > c.start);
}

function parseAny(text) {
  if (/<sync\s+start/i.test(text)) return { cues: parseSmi(text), format: 'smi' };
  return /\[events\]/i.test(text) && /^\s*dialogue\s*:/im.test(text) ? { cues: parseAss(text), format: 'ass' } : { cues: parseSrtVtt(text), format: 'srt' };
}

// Keep what a Chinese reader needs: Chinese lines only (bilingual files carry English too), no fansub credits.
function chineseOnly(cues) {
  const out = []; let english = 0; let credits = 0;
  for (const c of cues) {
    if (c.style && /(^|[^a-z])(eng|english|en)([^a-z]|$)/i.test(c.style) && !CJK.test(c.text)) { english++; continue; }
    if (CREDIT.test(c.text)) { credits++; continue; }
    const lines = c.text.split('\n').map((l) => l.trim()).filter(Boolean);
    const zh = lines.filter((l) => CJK.test(l));
    const en = lines.filter((l) => !CJK.test(l));
    english += en.length;
    if (!zh.length) continue;
    out.push({ start: c.start, end: c.end, text: zh.join('\n'), en: en.join(' ') });
  }
  out.sort((a, b) => a.start - b.start || a.end - b.end);
  // identical overlapping duplicates (same text, overlapping times) come from layered styles: keep one
  const dedup = [];
  for (const c of out) {
    const prev = dedup[dedup.length - 1];
    if (prev && prev.text === c.text && c.start < prev.end) { prev.end = Math.max(prev.end, c.end); continue; }
    dedup.push(c);
  }
  return { cues: dedup, droppedEnglishLines: english, droppedCredits: credits };
}

// ------------------------------------------------------------------ timing
const LONG_MS = 10000;
// Intervals that stand for speech: lines over 10 s (titles, signs) are left out and the rest are capped at 7 s.
function speechIv(cues, ratio = 1, offset = 0) {
  return merge(cues.filter((c) => c.end - c.start <= LONG_MS).map((c) => [c.start * ratio + offset, Math.min(c.end, c.start + 7000) * ratio + offset]));
}
// Speech intervals [start, end] in ms, sorted and merged.
function merge(intervals, gap = 0) {
  const s = intervals.filter((x) => x[1] > x[0]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1] + gap) last[1] = Math.max(last[1], x[1]); else out.push([x[0], x[1]]);
  }
  return out;
}
function totalLen(iv) { return iv.reduce((n, x) => n + x[1] - x[0], 0); }
// Length of the intersection of two merged interval lists.
function overlap(a, b) {
  let i = 0; let j = 0; let n = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i][0], b[j][0]); const hi = Math.min(a[i][1], b[j][1]);
    if (hi > lo) n += hi - lo;
    if (a[i][1] < b[j][1]) i++; else j++;
  }
  return n;
}
function mapped(iv, ratio, offset) { return iv.map((x) => [x[0] * ratio + offset, x[1] * ratio + offset]); }
// overlap(a moved by `off`, b) without building a moved copy
function overlapShift(a, b, off) {
  let i = 0; let j = 0; let n = 0;
  while (i < a.length && j < b.length) {
    const a0 = a[i][0] + off; const a1 = a[i][1] + off;
    const lo = Math.max(a0, b[j][0]); const hi = Math.min(a1, b[j][1]);
    if (hi > lo) n += hi - lo;
    if (a1 < b[j][1]) i++; else j++;
  }
  return n;
}

const RATIOS = [1, 25 / (24000 / 1001), (24000 / 1001) / 25, 1001 / 1000, 1000 / 1001, 25 / 24, 24 / 25];

function bestShift(sub, ref, { ratios = RATIOS, range = 180000, centre = 0 } = {}) {
  // Same speed unless another speed (a 25 fps or 1.001 conversion) fits clearly better: a cut that the other release
  // made differently also looks like a slow drift, and the per-stretch step below handles that better.
  let best = { score: -1, ratio: 1, offset: 0 };
  for (const ratio of ratios) {
    const scaled = mapped(sub, ratio, 0);
    let b = { score: -1, ratio, offset: 0 };
    for (let off = centre - range; off <= centre + range; off += 200) {
      const sc = overlapShift(scaled, ref, off);
      if (sc > b.score) b = { score: sc, ratio, offset: off };
    }
    if (ratio === 1 || b.score > best.score * 1.15) best = b;
  }
  const scaled = mapped(sub, best.ratio, 0);
  for (let off = best.offset - 250; off <= best.offset + 250; off += 10) {
    const sc = overlapShift(scaled, ref, off);
    if (sc > best.score) best = { ...best, score: sc, offset: off };
  }
  return best;
}

// After one global shift, some stretches may sit better a little earlier or later (a recap, an ad break or a scene that
// the other release cut differently). Cues are cut into stretches at pauses of 3+ seconds; each stretch finds where it
// fits best within 12 seconds, and a running median over neighbouring stretches keeps one-off guesses out, so the shift
// only changes where several stretches in a row agree. Kept only if the whole file matches better.
function refine(cues, ref, ratio, offset) {
  const groups = []; let cur = []; let curEnd = -Infinity;
  for (const c of cues) {
    const end = Math.min(c.end, c.start + 7000);
    if (cur.length && c.start - curEnd > 3000) { groups.push(cur); cur = []; curEnd = -Infinity; }
    cur.push(c);
    if (c.end - c.start <= LONG_MS) curEnd = Math.max(curEnd, end); else curEnd = Math.max(curEnd, c.start);
  }
  if (cur.length) groups.push(cur);
  const local = groups.map((g) => {
    const iv = speechIv(g, ratio, offset);
    if (!iv.length) return 0;
    const lo = iv[0][0] - 15000; const hi = iv[iv.length - 1][1] + 15000;
    const near = ref.filter((x) => x[1] > lo && x[0] < hi);
    const base = overlapShift(iv, near, 0);
    let best = { d: 0, sc: base };
    for (let d = -12000; d <= 12000; d += 50) {
      const sc = overlapShift(iv, near, d);
      if (sc > best.sc + 1) best = { d, sc };
    }
    return best.d;
  });
  const smooth = local.map((_, i) => {
    const w = local.slice(Math.max(0, i - 3), i + 4).sort((a, b) => a - b);
    return w[Math.floor(w.length / 2)];
  });
  const place = (shifts) => {
    const out = [];
    groups.forEach((g, gi) => {
      for (const c of g) out.push({ ...c, start: Math.round(c.start * ratio + offset + shifts[gi]), end: Math.round(c.end * ratio + offset + shifts[gi]) });
    });
    return inOrder(out);
  };
  const score = (cs) => overlap(speechIv(cs), ref);
  const plain = place(groups.map(() => 0));
  const shifted = place(smooth);
  const use = score(shifted) > score(plain) * 1.02;
  return { cues: use ? shifted : plain, groups: groups.length, movedGroups: use ? smooth.filter((d) => d !== 0).length : 0 };
}

// Cues in start order. A cue that a shift moved before the one ahead of it starts with it instead; nothing is pushed
// back because an earlier cue is still showing (overlapping cues are fine in subtitles).
function inOrder(cues) {
  let prevStart = -Infinity;
  return cues.map((c) => {
    if (c.start < prevStart) { const k = prevStart - c.start; c = { ...c, start: c.start + k, end: c.end + k }; }
    prevStart = c.start;
    return c;
  }).sort((a, b) => a.start - b.start);
}

// Bilingual subtitles carry the English line next to each Chinese one. Matching those English lines to the episode's own
// English track gives exact timing points all through the episode, so stretches that the two releases cut differently
// (ad breaks, recaps) each get their own shift. Each Chinese line takes the shift of the nearest timing point, after a
// running median over neighbouring points throws out stray matches.
const norm = (t) => String(t || '').toLowerCase().replace(/<[^>]+>|\{[^}]*\}/g, ' ').replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
function anchorMap(cues, refCues, guessOffset) {
  const ref = refCues.map((c) => ({ start: c.start, words: norm(c.text).split(' ').filter(Boolean) })).sort((a, b) => a.start - b.start);
  const firstAt = (t) => { let lo = 0; let hi = ref.length; while (lo < hi) { const m = (lo + hi) >> 1; if (ref[m].start < t) lo = m + 1; else hi = m; } return lo; };
  const anchors = [];
  for (const c of cues) {
    const words = norm(c.en).split(' ').filter(Boolean);
    if (words.length < 3 || words.join(' ').length < 10) continue;
    const expect = c.start + guessOffset;
    let best = null; let second = null;
    for (let i = firstAt(expect - 60000); i < ref.length && ref[i].start <= expect + 60000; i++) {
      const r = ref[i];
      if (!r.words.length || r.words[0] !== words[0]) continue;
      const rs = new Set(r.words); let common = 0;
      for (const w of new Set(words)) if (rs.has(w)) common++;
      const sim = common / Math.max(new Set(words).size, rs.size);
      if (sim < 0.75) continue;
      const cand = { sim, d: r.start - c.start, dist: Math.abs(r.start - expect) };
      if (!best || sim > best.sim || (sim === best.sim && cand.dist < best.dist)) { second = best; best = cand; } else if (!second || sim > second.sim) second = cand;
    }
    if (!best) continue;
    if (second && second.sim === best.sim && Math.abs(second.d - best.d) > 3000) continue; // a repeated line: can't tell which
    anchors.push({ t: c.start, d: best.d });
  }
  if (anchors.length < 40) return { ok: false, anchors: anchors.length };
  const med = anchors.map((_, i) => {
    const w = anchors.slice(Math.max(0, i - 4), i + 5).map((a) => a.d).sort((x, y) => x - y);
    return w[Math.floor(w.length / 2)];
  });
  const inl = anchors.map((a, i) => ({ ...a, m: med[i] })).filter((a) => Math.abs(a.d - a.m) <= 800);
  const span = inl.length ? inl[inl.length - 1].t - inl[0].t : 0;
  const total = cues.length ? cues[cues.length - 1].start - cues[0].start : 0;
  if (inl.length < 40 || span < 0.5 * total) return { ok: false, anchors: anchors.length, inliers: inl.length };
  const at = (t) => { let lo = 0; let hi = inl.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (inl[m].t <= t) lo = m; else hi = m - 1; } return lo; };
  const out = cues.map((c) => {
    const k = at(c.start); const k2 = Math.min(k + 1, inl.length - 1);
    const a = Math.abs(c.start - inl[k].t) <= Math.abs(inl[k2].t - c.start) ? inl[k] : inl[k2];
    return { ...c, start: Math.round(c.start + a.m), end: Math.round(c.end + a.m) };
  });
  const ds = inl.map((a) => a.m);
  return { ok: true, cues: inOrder(out), anchors: anchors.length, inliers: inl.length, shiftMinMs: Math.min(...ds), shiftMaxMs: Math.max(...ds) };
}

// ------------------------------------------------------------------ references from the video
function ffprobeJson(ffmpeg, file) {
  const probe = ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m, exe) => `ffprobe${exe || ''}`);
  const out = execFileSync(probe, ['-v', 'error', '-print_format', 'json', '-show_streams', file], { maxBuffer: 64 << 20 });
  return JSON.parse(out.toString('utf8'));
}

function refFromVideo(ffmpeg, video) {
  const own = refFromFile(ffmpeg, video);
  if (own) return own;
  const mks = path.join(path.dirname(video), `${path.basename(video, path.extname(video))}.mks`);
  return fs.existsSync(mks) ? refFromFile(ffmpeg, mks) : null;
}

function refFromFile(ffmpeg, video) {
  const info = ffprobeJson(ffmpeg, video);
  const subs = (info.streams || []).filter((s) => s.codec_type === 'subtitle' && /subrip|ass|ssa|webvtt|mov_text|text/.test(s.codec_name || ''));
  const lang = (s) => String((s.tags && s.tags.language) || '').toLowerCase();
  const title = (s) => String((s.tags && s.tags.title) || '');
  const pick = subs.find((s) => /^en/.test(lang(s)) && !/forced|signs?\b|songs?\b/i.test(title(s)) && !(s.disposition && s.disposition.forced))
    || subs.find((s) => !/^(zh|chi|zho)/.test(lang(s)));
  if (!pick) return null;
  const out = execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-map', `0:${pick.index}`, '-f', 'srt', '-'], { maxBuffer: 64 << 20 });
  const cues = parseSrtVtt(out.toString('utf8'));
  return cues.length ? { cues, source: `track ${pick.index} (${lang(pick) || 'und'}${title(pick) ? `, ${title(pick)}` : ''})` } : null;
}

// When people speak: 10 ms frames of the first audio track's loudness in the voice band, above an adaptive threshold.
function speechFromAudio(ffmpeg, video) {
  const raw = execFileSync(ffmpeg, ['-v', 'error', '-i', video, '-map', '0:a:0', '-ac', '1', '-ar', '8000',
    '-af', 'highpass=f=250,lowpass=f=3000', '-f', 's16le', '-'], { maxBuffer: 1 << 30 });
  const n = Math.floor(raw.length / 2); const frame = 80; const energies = [];
  for (let i = 0; i + frame <= n; i += frame) {
    let e = 0; for (let k = 0; k < frame; k++) { const v = raw.readInt16LE((i + k) * 2); e += v * v; }
    energies.push(10 * Math.log10(e / frame + 1));
  }
  const sorted = [...energies].sort((a, b) => a - b);
  const q = (p) => sorted[Math.floor(p * (sorted.length - 1))];
  const thr = q(0.3) + 0.45 * (q(0.95) - q(0.3));
  const iv = []; let s = -1;
  energies.forEach((e, i) => { if (e > thr && s < 0) s = i; if (e <= thr && s >= 0) { iv.push([s * 10, i * 10]); s = -1; } });
  if (s >= 0) iv.push([s * 10, energies.length * 10]);
  return merge(iv, 300).filter((x) => x[1] - x[0] >= 200);
}

// ------------------------------------------------------------------ output
function fmt(ms) {
  ms = Math.max(0, Math.round(ms));
  const h = Math.floor(ms / 3600000); const m = Math.floor((ms % 3600000) / 60000); const s = Math.floor((ms % 60000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`;
}
function toSrt(cues) {
  return cues.map((c, i) => `${i + 1}\r\n${fmt(c.start)} --> ${fmt(c.end)}\r\n${c.text.replace(/\n/g, '\r\n')}\r\n`).join('\r\n');
}

// ------------------------------------------------------------------ main
function ffmpegPath(o) {
  if (o.ffmpeg) return o.ffmpeg;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8'));
    if (cfg.ffmpegPath) return cfg.ffmpegPath;
  } catch { /* no config */ }
  return 'ffmpeg';
}

const EP_RE = /S(\d{1,2})[ ._-]?E(\d{1,3})/i;
function walkFiles(dir, re, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, re, out); else if (re.test(e.name)) out.push(full);
  }
  return out;
}
function epKey(file) { const m = path.basename(file).match(EP_RE); return m ? `S${String(Number(m[1])).padStart(2, '0')}E${String(Number(m[2])).padStart(2, '0')}` : null; }

function batch(o) {
  // one per episode: while Home Stream swaps an MKV for its MP4 both can be there for a moment
  const seen = new Set();
  const videos = walkFiles(o.videos, /\.(mkv|mp4|m4v)$/i).filter((f) => !/\.partial\./i.test(f)).sort()
    .filter((f) => { const k = f.slice(0, -path.extname(f).length).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  const subs = walkFiles(o.subs, /\.(ass|ssa|srt)$/i);
  const byEp = new Map();
  for (const f of subs) { const k = epKey(f); if (k) { if (!byEp.has(k)) byEp.set(k, []); byEp.get(k).push(f); } }
  const rows = []; let poor = 0; let missing = 0;
  for (const v of videos.sort()) {
    const k = epKey(v);
    const cands = (k && byEp.get(k)) || [];
    const out = path.join(path.dirname(v), `${path.basename(v, path.extname(v))}.zh.srt`);
    if (!cands.length) { rows.push({ episode: k, video: path.basename(v), result: 'no subtitle file' }); missing++; continue; }
    if (fs.existsSync(out) && !o.overwrite) { rows.push({ episode: k, video: path.basename(v), result: 'already has .zh.srt' }); continue; }
    const r = run({ sub: cands[0], out, video: v, ffmpeg: o.ffmpeg, force: o.force });
    if (!r.ok) poor++;
    rows.push({ episode: k, video: path.basename(v), sub: path.basename(cands[0]), result: r.written ? (r.ok ? 'ok' : 'written anyway (--force)') : 'not written', matchBefore: r.matchBefore, matchAfter: r.matchAfter, method: r.method, offsetMs: r.offsetMs, ratio: r.ratio, anchors: r.anchors, anchorInliers: r.anchorInliers, shiftMinMs: r.shiftMinMs, shiftMaxMs: r.shiftMaxMs, groupsMovedExtra: r.groupsMovedExtra, cues: r.cuesOut, reference: r.reference, error: r.error || r.refError });
  }
  console.log(JSON.stringify({ videos: videos.length, subtitleFiles: subs.length, poor, missing, rows }, null, 1));
  process.exitCode = poor || missing ? 2 : 0;
}

function main() {
  const o = args(process.argv);
  if (o.videos && o.subs) { batch(o); return; }
  const r = run(o);
  console.log(o.json ? JSON.stringify(r) : JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 2;
}

function run(o) {
  if (!o.sub || !o.out) {
    console.error('usage: node tools/subs-zh.js --sub FILE --out FILE.zh.srt [--video FILE] [--ref FILE] [--ffmpeg PATH] [--json]');
    console.error('   or: node tools/subs-zh.js --videos DIR --subs DIR [--ffmpeg PATH] [--force] [--overwrite]');
    process.exit(64);
  }
  const report = { sub: path.basename(o.sub), out: o.out };
  const { text: rawText, encoding } = decode(fs.readFileSync(o.sub));
  report.encoding = encoding;
  const parsed = parseAny(rawText);
  report.format = parsed.format; report.cuesIn = parsed.cues.length;
  const zh = chineseOnly(parsed.cues);
  report.droppedEnglishLines = zh.droppedEnglishLines; report.droppedCredits = zh.droppedCredits;
  let cues = zh.cues;
  const allText = cues.map((c) => c.text).join('\n');
  report.script = scriptOf(allText);
  if (report.script === 'zh-Hant') {
    let changed = 0;
    cues = cues.map((c) => { const r = toSimplified(c.text); changed += r.changed; return { ...c, text: r.text }; });
    report.convertedToSimplified = changed;
  }
  if (cues.length < 20) { report.error = 'too few Chinese lines'; return report; }

  let ref = null;
  const ffmpeg = ffmpegPath(o);
  try {
    if (o.ref) { const r = decode(fs.readFileSync(o.ref)).text; ref = { cues: parseAny(r).cues, source: path.basename(o.ref) }; }
    else if (o.video) ref = refFromVideo(ffmpeg, o.video);
  } catch (e) { report.refError = String(e.message || e).slice(0, 300); }
  let refIv;
  if (ref && ref.cues.length >= 20) { refIv = speechIv(ref.cues); report.reference = `subtitles: ${ref.source}`; }
  else if (o.video) {
    try { refIv = speechFromAudio(ffmpeg, o.video); report.reference = 'speech in the audio'; } catch (e) { report.refError = String(e.message || e).slice(0, 300); }
  }
  if (!refIv || !refIv.length) { report.error = 'nothing to time against'; return report; }

  const subIv = speechIv(cues);
  const subLen = totalLen(subIv);
  report.matchBefore = +(overlap(subIv, refIv) / subLen).toFixed(3);
  const best = bestShift(subIv, refIv);
  report.ratio = +best.ratio.toFixed(6); report.offsetMs = best.offset;
  let timed = null;
  if (ref && ref.cues.length >= 20 && best.ratio === 1 && cues.some((c) => c.en)) {
    const a = anchorMap(cues, ref.cues, best.offset);
    report.anchors = a.anchors; if (a.inliers != null) report.anchorInliers = a.inliers;
    if (a.ok) { timed = a.cues; report.method = 'text anchors'; report.shiftMinMs = a.shiftMinMs; report.shiftMaxMs = a.shiftMaxMs; }
  }
  if (!timed) {
    const r = refine(cues, refIv, best.ratio, best.offset);
    timed = r.cues; report.method = 'speech overlap'; report.groups = r.groups; report.groupsMovedExtra = r.movedGroups;
  }
  cues = timed;
  report.matchAfter = +(overlap(speechIv(cues), refIv) / totalLen(speechIv(cues))).toFixed(3);
  report.cuesOut = cues.length;
  // A good match: most Chinese lines sit where the reference has speech or subtitles.
  const good = report.reference.startsWith('subtitles') ? 0.7 : 0.55;
  report.ok = report.matchAfter >= good;
  if (report.ok || o.force) {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, toSrt(cues), 'utf8');
    report.written = true;
  }
  return report;
}

if (require.main === module) main();
module.exports = { run, anchorMap, inOrder, speechIv, decode, parseAny, chineseOnly, toSimplified, scriptOf, merge, overlap, bestShift, refine, toSrt, parseSrtVtt,
  totalLen, refFromVideo, speechFromAudio, ffmpegPath, CJK };
