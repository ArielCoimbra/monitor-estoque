import { createClient } from '@supabase/supabase-js';
import { chromium } from 'playwright';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const HOJE = new Date().toISOString().split('T')[0];

function limparPreco(texto) {
  if (!texto) return null;
  const limpo = texto.replace(/[^\d,]/g, '').replace(',', '.');
  const num = parseFloat(limpo);
  return isNaN(num) ? null : num;
}

// Rola a página até o fim real: só para quando a altura não crescer mais por 3 checagens seguidas
async function autoScrollProfundo(page) {
  await page.evaluate(async () => {
    let alturaAnterior = 0;
    let tentativasSemCrescer = 0;
    const maxIteracoes = 100;

    for (let i = 0; i < maxIteracoes; i++) {
      window.scrollTo(0, document.body.scrollHeight);
      await new Promise(r => setTimeout(r, 800));

      const novaAltura = document.body.scrollHeight;
      if (novaAltura === alturaAnterior) {
        tentativasSemCrescer++;
        if (tentativasSemCrescer >= 3) break;
      } else {
        tentativasSemCrescer = 0;
        alturaAnterior = novaAltura;
      }
    }
    window.scrollTo(0, 0);
  });
}

// Clica em botões de "Carregar mais" / "Ver mais veículos" na mesma página
async function clicarCarregarMais(page) {
  for (let i = 0; i < 15; i++) {
    const clicou = await page.evaluate(() => {
      const regex = /^(carregar mais|ver mais|mostrar mais|mais veículos|mais carros)/i;
      const botoes = Array.from(document.querySelectorAll('button, a'));
      const alvo = botoes.find(el => {
        const txt = (el.innerText || '').trim();
        const visivel = el.offsetParent !== null;
        return visivel && regex.test(txt);
      });
      if (alvo) {
        alvo.click();
        return true;
      }
      return false;
    });

    if (!clicou) break;
    await page.waitForTimeout(2500);
    try {
      await page.waitForLoadState('networkidle', { timeout: 6000 });
    } catch {}
    await autoScrollProfundo(page);
  }
}

// Se cair numa home institucional com poucos carros, procura e clica em "Ver estoque completo"
async function tentarIrParaEstoqueCompleto(page) {
  const clicou = await page.evaluate(() => {
    const regexEstoque = /(ver estoque completo|estoque completo|ver todo o estoque|todos os veículos|nosso estoque|ver estoque)/i;
    const candidatos = Array.from(document.querySelectorAll('a[href], button'));
    const alvo = candidatos.find(el => {
      const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
      const visivel = el.offsetParent !== null;
      return visivel && txt.length > 0 && txt.length < 40 && regexEstoque.test(txt);
    });
    if (alvo) {
      alvo.click();
      return alvo.innerText.trim();
    }
    return null;
  });

  if (clicou) {
    console.log(`Navegando para: "${clicou}"...`);
    await page.waitForTimeout(3000);
    try {
      await page.waitForLoadState('networkidle', { timeout: 10000 });
    } catch {}
    return true;
  }
  return false;
}

// Extrai os veículos da tela atual usando as 3 camadas
async function extrairVeiculosDaTela(page, urlBase) {
  const veiculos = await page.evaluate((base) => {
    const vistos = new Set();
    const encontrados = [];

    function criarSlug(texto) {
      return (texto || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
    }

    function extrairDoElemento(el, urlForcada = null, permitirSemLink = false) {
      const linkEl = el.tagName === 'A' ? el : el.querySelector('a[href]');
      const hrefRaw = urlForcada || (linkEl ? linkEl.getAttribute('href') : null);
      const isWhatsappOuInvalido =
        !hrefRaw ||
        hrefRaw.startsWith('javascript') ||
        hrefRaw.startsWith('#') ||
        hrefRaw.startsWith('tel:') ||
        hrefRaw.startsWith('mailto:') ||
        hrefRaw.includes('wa.me') ||
        hrefRaw.includes('whatsapp');

      if (isWhatsappOuInvalido && !permitirSemLink) return;

      const texto = (el.innerText || '').replace(/\s+/g, ' ').trim();
      if (texto.length < 15 || texto.length > 600) return;

      const precoMatch = texto.match(/R\$\s*[\d\.]+(?:,\d{2})?/);
      if (!precoMatch) return;

      const anoMatch = texto.match(/\b(19\d{2}|20\d{2})\b/);
      const tituloLimpo = texto.split('R$')[0].trim().slice(0, 120);
      if (tituloLimpo.length < 4) return;

      let urlAnuncio = base;
      let veiculoKey = '';

      if (!isWhatsappOuInvalido) {
        try {
          urlAnuncio = hrefRaw.startsWith('http') ? hrefRaw : new URL(hrefRaw, base).href;
        } catch {
          urlAnuncio = base;
        }
        const urlSemQuery = urlAnuncio.split('?')[0].split('#')[0];
        if (urlSemQuery === base.split('?')[0].split('#')[0] && !permitirSemLink) return;
        veiculoKey = urlSemQuery;
      } else {
        const baseClean = base.split('?')[0].split('#')[0].replace(/\/$/, '');
        veiculoKey = `${baseClean}#${criarSlug(tituloLimpo)}-${anoMatch ? anoMatch[0] : 'sa'}`;
        urlAnuncio = base;
      }

      if (vistos.has(veiculoKey)) return;

      const img = el.querySelector('img');
      const urlFoto = img
        ? (img.getAttribute('src') || img.getAttribute('data-src') || img.getAttribute('data-lazy-src'))
        : null;

      vistos.add(veiculoKey);
      encontrados.push({
        veiculo_key: veiculoKey,
        titulo: tituloLimpo,
        ano: anoMatch ? anoMatch[0] : null,
        preco_texto: precoMatch[0],
        url_anuncio: urlAnuncio,
        url_foto: urlFoto
      });
    }

    // Camada 1: seletores clássicos de plataformas automotivas
    const seletoresClassicos = [
      'a[href*="/veiculo/"]',
      'a[href*="/carro/"]',
      'a[href*="/anuncio/"]',
      'a[href*="/estoque/"]',
      '.card-veiculo',
      '.veiculo-item',
      '.estoque-item',
      '.item-veiculo',
      '.vehicle-card',
      '.car-card'
    ].join(', ');

    document.querySelectorAll(seletoresClassicos).forEach(el => extrairDoElemento(el));

    // Camada 2: links <a> com preço (R$) dentro ou no elemento pai
    if (encontrados.length <= 3) {
      document.querySelectorAll('a[href]').forEach(a => {
        const textoLink = (a.innerText || '').trim();
        if (/R\$\s*[\d\.]+/.test(textoLink)) {
          extrairDoElemento(a);
        } else if (a.querySelector('img')) {
          const pai = a.parentElement;
          if (pai && /R\$\s*[\d\.]+/.test(pai.innerText || '')) {
            extrairDoElemento(pai, a.getAttribute('href'));
          }
        }
      });
    }

    // Camada 3: Universal (sites próprios / JS / Google Sheets / sem link individual)
    if (encontrados.length <= 3) {
      const candidatos = document.querySelectorAll('article, .card, [class*="card"], [class*="car"], [class*="veic"], div, li');
      candidatos.forEach(el => {
        const texto = (el.innerText || '').trim();
        if (texto.length < 15 || texto.length > 500) return;
        if (!/R\$\s*[\d\.]+/.test(texto)) return;
        if (!el.querySelector('img')) return;

        const qtdPrecos = (texto.match(/R\$/g) || []).length;
        if (qtdPrecos > 2) return;

        extrairDoElemento(el, null, true);
      });
    }

    return encontrados;
  }, urlBase);

  return veiculos.map(v => {
    const partes = (v.titulo || '').split(' ').filter(Boolean);
    return {
      veiculo_key: v.veiculo_key,
      marca: partes[0] || null,
      modelo: partes.slice(1, 3).join(' ') || v.titulo,
      versao: partes.slice(3).join(' ') || null,
      ano: v.ano,
      preco: limparPreco(v.preco_texto),
      url_anuncio: v.url_anuncio,
      url_foto: v.url_foto
    };
  });
}

// Tenta ir para a próxima página (página 2, 3, 4... ou botão "Próxima" / ">")
async function irParaProximaPagina(page, numeroPaginaAtual) {
  const proxima = numeroPaginaAtual + 1;
  const clicou = await page.evaluate((proxNum) => {
    // 1. Tenta rel="next" ou aria-label de próxima página
    const seletorDireto = document.querySelector('a[rel="next"], button[rel="next"], a[aria-label*="próxim" i], a[aria-label*="next" i], button[aria-label*="próxim" i]');
    if (seletorDireto && seletorDireto.offsetParent !== null && !seletorDireto.classList.contains('disabled')) {
      seletorDireto.click();
      return 'rel-next';
    }

    // 2. Tenta texto "Próxima", "Próximo", "Next", ">", "»"
    const links = Array.from(document.querySelectorAll('a, button'));
    const regexProx = /^(próxima|proxima|próximo|proximo|next|›|»|>)$/i;
    const btnProx = links.find(el => {
      const txt = (el.innerText || '').trim();
      const desabilitado = el.disabled || el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true';
      return el.offsetParent !== null && !desabilitado && regexProx.test(txt);
    });
    if (btnProx) {
      btnProx.click();
      return btnProx.innerText.trim();
    }

    // 3. Tenta clicar diretamente no número da próxima página (ex: "2", "3", "4")
    const btnNumero = links.find(el => {
      const txt = (el.innerText || '').trim();
      const desabilitado = el.disabled || el.classList.contains('disabled');
      const dentroDePaginacao = el.closest('nav, [class*="pag"], [id*="pag"], ul');
      return el.offsetParent !== null && !desabilitado && dentroDePaginacao && txt === String(proxNum);
    });
    if (btnNumero) {
      btnNumero.click();
      return `página ${proxNum}`;
    }

    return null;
  }, proxima);

  if (clicou) {
    console.log(`Avançando paginação via: "${clicou}"...`);
    await page.waitForTimeout(3000);
    try {
      await page.waitForLoadState('networkidle', { timeout: 10000 });
    } catch {}
    return true;
  }
  return false;
}

// Orquestra tudo: espera carregar, tenta abrir estoque completo, rola tudo e percorre paginação
async function coletarLojaCompleta(page, urlBase) {
  try {
    await page.waitForLoadState('networkidle', { timeout: 12000 });
  } catch {}
  await page.waitForTimeout(4000);

  await autoScrollProfundo(page);
  await clicarCarregarMais(page);

  let daTela = await extrairVeiculosDaTela(page, page.url());

  // Se achou poucos carros na home (<= 15), tenta clicar em "Ver estoque completo"
  if (daTela.length <= 15) {
    const mudouDePagina = await tentarIrParaEstoqueCompleto(page);
    if (mudouDePagina) {
      await autoScrollProfundo(page);
      await clicarCarregarMais(page);
      daTela = await extrairVeiculosDaTela(page, page.url());
    }
  }

  const todosMap = new Map();
  daTela.forEach(v => todosMap.set(v.veiculo_key, v));
  console.log(`Página 1: ${daTela.length} veículos (total acumulado: ${todosMap.size}).`);

  // Loop de paginação (até 25 páginas por loja)
  const maxPaginas = 25;
  for (let pag = 1; pag < maxPaginas; pag++) {
    const avancar = await irParaProximaPagina(page, pag);
    if (!avancar) break;

    await autoScrollProfundo(page);
    await clicarCarregarMais(page);

    const novos = await extrairVeiculosDaTela(page, page.url());
    let adicionadosNestaPagina = 0;
    for (const v of novos) {
      if (!todosMap.has(v.veiculo_key)) {
        todosMap.set(v.veiculo_key, v);
        adicionadosNestaPagina++;
      }
    }

    console.log(`Página ${pag + 1}: ${novos.length} lidos | +${adicionadosNestaPagina} novos (total: ${todosMap.size}).`);

    // Se a página não trouxe nenhum carro novo, evita loop infinito
    if (adicionadosNestaPagina === 0) break;
  }

  return Array.from(todosMap.values());
}

async function rodar() {
  const { data: lojas, error } = await supabase
    .from('lojas')
    .select('*')
    .eq('ativo', true);

  if (error) throw error;
  if (!lojas || lojas.length === 0) {
    console.log('Nenhuma loja ativa cadastrada.');
    return;
  }

  const browser = await chromium.launch({ headless: true });

  for (const loja of lojas) {
    console.log(`\n--- Coletando: ${loja.nome} (${loja.url_site}) ---`);
    const page = await browser.newPage({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 }
    });

    try {
      await page.goto(loja.url_site, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const atuais = await coletarLojaCompleta(page, loja.url_site);
      console.log(`TOTAL FINAL em ${loja.nome}: ${atuais.length} veículos.`);

      if (atuais.length === 0) {
        await page.close();
        continue;
      }

      // Busca o último estoque salvo antes de hoje
      const { data: ultimoRegistro } = await supabase
        .from('estoque_diario')
        .select('data_coleta')
        .eq('loja_id', loja.id)
        .lt('data_coleta', HOJE)
        .order('data_coleta', { ascending: false })
        .limit(1);

      let anteriores = [];
      if (ultimoRegistro && ultimoRegistro.length > 0) {
        const dataAnt = ultimoRegistro[0].data_coleta;
        const { data } = await supabase
          .from('estoque_diario')
          .select('*')
          .eq('loja_id', loja.id)
          .eq('data_coleta', dataAnt);
        anteriores = data || [];
      }

      // Limpa coleta anterior do mesmo dia
      await supabase
        .from('estoque_diario')
        .delete()
        .eq('loja_id', loja.id)
        .eq('data_coleta', HOJE);

      // Salva o estoque de hoje em lotes de 100 para não estourar limite do Supabase
      const linhasHoje = atuais.map(v => ({
        data_coleta: HOJE,
        loja_id: loja.id,
        ...v
      }));
      for (let i = 0; i < linhasHoje.length; i += 100) {
        await supabase.from('estoque_diario').insert(linhasHoje.slice(i, i + 100));
      }

      // Calcula movimentações se já houver dia anterior
      if (anteriores.length > 0) {
        const mapAnt = new Map(anteriores.map(a => [a.veiculo_key, a]));
        const mapHoje = new Map(atuais.map(a => [a.veiculo_key, a]));
        const movs = [];

        for (const v of atuais) {
          const ant = mapAnt.get(v.veiculo_key);
          if (!ant) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'ENTROU',
              veiculo_key: v.veiculo_key,
              marca: v.marca,
              modelo: v.modelo,
              versao: v.versao,
              ano: v.ano,
              preco_novo: v.preco,
              url_anuncio: v.url_anuncio
            });
          } else if (v.preco && ant.preco && Number(v.preco) !== Number(ant.preco)) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'PRECO_ALTERADO',
              veiculo_key: v.veiculo_key,
              marca: v.marca,
              modelo: v.modelo,
              versao: v.versao,
              ano: v.ano,
              preco_anterior: ant.preco,
              preco_novo: v.preco,
              url_anuncio: v.url_anuncio
            });
          }
        }

        for (const a of anteriores) {
          if (!mapHoje.has(a.veiculo_key)) {
            movs.push({
              data_evento: HOJE,
              loja_id: loja.id,
              tipo: 'SAIU',
              veiculo_key: a.veiculo_key,
              marca: a.marca,
              modelo: a.modelo,
              versao: a.versao,
              ano: a.ano,
              preco_anterior: a.preco,
              url_anuncio: a.url_anuncio
            });
          }
        }

        if (movs.length > 0) {
          for (let i = 0; i < movs.length; i += 100) {
            await supabase.from('movimentacoes').insert(movs.slice(i, i + 100));
          }
          console.log(`Registradas ${movs.length} movimentações.`);
        }
      } else {
        console.log('Primeira coleta desta loja (base inicial salva).');
      }
    } catch (err) {
      console.error(`Erro na loja ${loja.nome}:`, err.message);
    }

    await page.close();
  }

  await browser.close();
}

rodar().catch(err => {
  console.error('ERRO DETALHADO:', JSON.stringify(err, null, 2));
  console.error(err);
  process.exit(1);
});
