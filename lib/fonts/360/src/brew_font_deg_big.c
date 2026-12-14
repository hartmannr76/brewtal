/*******************************************************************************
 * Size: 18 px
 * Bpp: 4
 * Opts: --no-compress --bpp 4 --format lvgl --lv-include lvgl.h --size 18 --font Inter-400-Slant4.ttf -r 176,67,70 --lv-font-name brew_font_deg_big -o c:\Users\hartm\Downloads\brewdial\brewdial\lib\fonts\360\src\brew_font_deg_big.c
 ******************************************************************************/

#ifdef LV_LVGL_H_INCLUDE_SIMPLE
#include "lvgl.h"
#else
#include "lvgl.h"
#endif

#ifndef BREW_FONT_DEG_BIG
#define BREW_FONT_DEG_BIG 1
#endif

#if BREW_FONT_DEG_BIG

/*-----------------
 *    BITMAPS
 *----------------*/

/*Store the image of the glyphs*/
static LV_ATTRIBUTE_LARGE_CONST const uint8_t glyph_bitmap[] = {
    /* U+0043 "C" */
    0x0, 0x0, 0x3a, 0xdf, 0xea, 0x20, 0x0, 0x0,
    0x7f, 0xfa, 0x9b, 0xff, 0x40, 0x0, 0x6f, 0xa0,
    0x0, 0x3, 0xfe, 0x0, 0x1f, 0xb0, 0x0, 0x0,
    0x6, 0xf5, 0x7, 0xf2, 0x0, 0x0, 0x0, 0x19,
    0x50, 0xcc, 0x0, 0x0, 0x0, 0x0, 0x0, 0xf,
    0x90, 0x0, 0x0, 0x0, 0x0, 0x0, 0xf8, 0x0,
    0x0, 0x0, 0x0, 0x0, 0xf, 0x90, 0x0, 0x0,
    0x0, 0x0, 0x0, 0xdc, 0x0, 0x0, 0x0, 0x5,
    0x91, 0x9, 0xf3, 0x0, 0x0, 0x0, 0xed, 0x0,
    0x1f, 0xd2, 0x0, 0x1, 0xbf, 0x40, 0x0, 0x4f,
    0xfb, 0x9a, 0xff, 0x50, 0x0, 0x0, 0x2a, 0xef,
    0xea, 0x20, 0x0,

    /* U+0046 "F" */
    0xb, 0xff, 0xff, 0xff, 0xf8, 0xc, 0xe7, 0x77,
    0x77, 0x73, 0xd, 0xb0, 0x0, 0x0, 0x0, 0xe,
    0xa0, 0x0, 0x0, 0x0, 0xf, 0x90, 0x0, 0x0,
    0x0, 0x1f, 0x92, 0x22, 0x22, 0x10, 0x2f, 0xff,
    0xff, 0xff, 0x80, 0x3f, 0x85, 0x55, 0x55, 0x20,
    0x4f, 0x40, 0x0, 0x0, 0x0, 0x5f, 0x30, 0x0,
    0x0, 0x0, 0x7f, 0x20, 0x0, 0x0, 0x0, 0x8f,
    0x10, 0x0, 0x0, 0x0, 0x9f, 0x0, 0x0, 0x0,
    0x0, 0xae, 0x0, 0x0, 0x0, 0x0,

    /* U+00B0 "°" */
    0x0, 0x0, 0x0, 0x0, 0x8, 0xff, 0x90, 0x8,
    0xf6, 0x6f, 0x70, 0xf6, 0x0, 0x9c, 0xf, 0x40,
    0x9, 0xb0, 0xdb, 0x25, 0xf6, 0x3, 0xef, 0xf8,
    0x0, 0x0, 0x31, 0x0
};


/*---------------------
 *  GLYPH DESCRIPTION
 *--------------------*/

static const lv_font_fmt_txt_glyph_dsc_t glyph_dsc[] = {
    {.bitmap_index = 0, .adv_w = 0, .box_w = 0, .box_h = 0, .ofs_x = 0, .ofs_y = 0} /* id = 0 reserved */,
    {.bitmap_index = 0, .adv_w = 208, .box_w = 13, .box_h = 14, .ofs_x = 0, .ofs_y = 0},
    {.bitmap_index = 91, .adv_w = 160, .box_w = 10, .box_h = 14, .ofs_x = 1, .ofs_y = 0},
    {.bitmap_index = 161, .adv_w = 122, .box_w = 7, .box_h = 8, .ofs_x = 0, .ofs_y = 7}
};

/*---------------------
 *  CHARACTER MAPPING
 *--------------------*/

static const uint16_t unicode_list_0[] = {
    0x0, 0x3, 0x6d
};

/*Collect the unicode lists and glyph_id offsets*/
static const lv_font_fmt_txt_cmap_t cmaps[] =
{
    {
        .range_start = 67, .range_length = 110, .glyph_id_start = 1,
        .unicode_list = unicode_list_0, .glyph_id_ofs_list = NULL, .list_length = 3, .type = LV_FONT_FMT_TXT_CMAP_SPARSE_TINY
    }
};

/*-----------------
 *    KERNING
 *----------------*/


/*Pair left and right glyphs for kerning*/
static const uint8_t kern_pair_glyph_ids[] =
{
    2, 1
};

/* Kerning between the respective left and right glyphs
 * 4.4 format which needs to scaled with `kern_scale`*/
static const int8_t kern_pair_values[] =
{
    -3
};

/*Collect the kern pair's data in one place*/
static const lv_font_fmt_txt_kern_pair_t kern_pairs =
{
    .glyph_ids = kern_pair_glyph_ids,
    .values = kern_pair_values,
    .pair_cnt = 1,
    .glyph_ids_size = 0
};

/*--------------------
 *  ALL CUSTOM DATA
 *--------------------*/

#if LVGL_VERSION_MAJOR == 8
/*Store all the custom data of the font*/
static  lv_font_fmt_txt_glyph_cache_t cache;
#endif

#if LVGL_VERSION_MAJOR >= 8
static const lv_font_fmt_txt_dsc_t font_dsc = {
#else
static lv_font_fmt_txt_dsc_t font_dsc = {
#endif
    .glyph_bitmap = glyph_bitmap,
    .glyph_dsc = glyph_dsc,
    .cmaps = cmaps,
    .kern_dsc = &kern_pairs,
    .kern_scale = 16,
    .cmap_num = 1,
    .bpp = 4,
    .kern_classes = 0,
    .bitmap_format = 0,
#if LVGL_VERSION_MAJOR == 8
    .cache = &cache
#endif
};



/*-----------------
 *  PUBLIC FONT
 *----------------*/

/*Initialize a public general font descriptor*/
#if LVGL_VERSION_MAJOR >= 8
const lv_font_t brew_font_deg_big = {
#else
lv_font_t brew_font_deg_big = {
#endif
    .get_glyph_dsc = lv_font_get_glyph_dsc_fmt_txt,    /*Function pointer to get glyph's data*/
    .get_glyph_bitmap = lv_font_get_bitmap_fmt_txt,    /*Function pointer to get glyph's bitmap*/
    .line_height = 15,          /*The maximum line height required by the font*/
    .base_line = 0,             /*Baseline measured from the bottom of the line*/
#if !(LVGL_VERSION_MAJOR == 6 && LVGL_VERSION_MINOR == 0)
    .subpx = LV_FONT_SUBPX_NONE,
#endif
#if LV_VERSION_CHECK(7, 4, 0) || LVGL_VERSION_MAJOR >= 8
    .underline_position = -2,
    .underline_thickness = 1,
#endif
    .dsc = &font_dsc,          /*The custom font data. Will be accessed by `get_glyph_bitmap/dsc` */
#if LV_VERSION_CHECK(8, 2, 0) || LVGL_VERSION_MAJOR >= 9
    .fallback = NULL,
#endif
    .user_data = NULL,
};



#endif /*#if BREW_FONT_DEG_BIG*/

